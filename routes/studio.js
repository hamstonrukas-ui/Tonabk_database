import express from "express";
import multer from "multer";
import { randomUUID } from "crypto";
import { verifyAuth, supabaseAdmin } from "../middleware/verifyAuth.js";
import { estAdminSecondaire } from "../middleware/roles.js";
import { ErreurIA, MODELE_PAR_DEFAUT } from "../lib/analysePhoto.js";
import { ecrirePub } from "../lib/studioIA.js";

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024 } });

export const BUCKET_VIDEOS = "videos-pub";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_VIDEOS_PAR_JOUR = 15;
const TAILLE_MAX = 40 * 1024 * 1024;
const TYPES = { "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov" };
const DUREE_VIDEO_H = 50; // un peu plus que les 48 h de Mali mupya

const estAdmin = (req) => req.user.app_metadata?.role === "admin" || req.user.user_metadata?.role === "admin";
const equipe = (req) => estAdmin(req) || estAdminSecondaire(req);

// Boutique du commerçant (ou de l'équipe), active
async function boutiqueAutorisee(req, id) {
  if (!UUID.test(String(id || ""))) return { code: 400, error: "Boutique invalide" };
  const { data: b } = await supabaseAdmin.from("boutiques").select("id, owner_id, statut").eq("id", id).maybeSingle();
  if (!b) return { code: 404, error: "Boutique introuvable" };
  if (b.owner_id !== req.user.id && !equipe(req)) return { code: 403, error: "Cette boutique n'est pas la vôtre" };
  if (b.statut !== "actif") return { code: 403, error: "Votre boutique n'est pas active" };
  return { boutique: b };
}

// Plafond de coût de l'IA par utilisateur et par jour
const MAX_IA_PAR_JOUR = Number(process.env.STUDIO_IA_MAX_PAR_JOUR) || 40;
const compteurs = new Map();
function consommerIA(userId) {
  const jour = new Date().toISOString().slice(0, 10), cle = `${userId}|${jour}`;
  const n = (compteurs.get(cle) || 0) + 1;
  if (n > MAX_IA_PAR_JOUR) return false;
  compteurs.set(cle, n);
  if (compteurs.size > 500) for (const k of compteurs.keys()) if (!k.endsWith(jour)) compteurs.delete(k);
  return true;
}

// POST /api/studio/video/url-envoi   { boutique_id, type, taille }
// Donne au téléphone une adresse d'envoi direct vers Supabase Storage (la vidéo ne passe pas par Render).
router.post("/video/url-envoi", verifyAuth, async (req, res) => {
  const { boutique_id, type, taille } = req.body || {};
  const ext = TYPES[String(type || "").split(";")[0]];
  if (!ext) return res.status(400).json({ error: "Format de vidéo non accepté (mp4, webm ou mov)" });
  if (!(Number(taille) > 0) || Number(taille) > TAILLE_MAX) return res.status(413).json({ error: "Vidéo trop lourde (40 Mo maximum)" });

  const v = await boutiqueAutorisee(req, boutique_id);
  if (!v.boutique) return res.status(v.code).json({ error: v.error });

  const depuis = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const { count } = await supabaseAdmin.from("videos_pub").select("id", { count: "exact", head: true }).eq("boutique_id", boutique_id).gt("created_at", depuis);
  if ((count || 0) >= MAX_VIDEOS_PAR_JOUR) return res.status(429).json({ error: `Limite de ${MAX_VIDEOS_PAR_JOUR} vidéos par jour atteinte. Réessayez demain.` });

  const chemin = `boutiques/${boutique_id}/${randomUUID()}.${ext}`;
  const { data, error } = await supabaseAdmin.storage.from(BUCKET_VIDEOS).createSignedUploadUrl(chemin);
  if (error) { console.error("[STUDIO] url d'envoi", error.message); return res.status(500).json({ error: "Stockage indisponible, réessayez" }); }

  await supabaseAdmin.from("videos_pub").insert({
    boutique_id, auteur_id: req.user.id, chemin, expire_le: new Date(Date.now() + DUREE_VIDEO_H * 3600 * 1000).toISOString(),
  });
  const { data: pub } = supabaseAdmin.storage.from(BUCKET_VIDEOS).getPublicUrl(chemin);
  res.json({ chemin, token: data.token, url_publique: pub.publicUrl });
});

// POST /api/studio/ia/pub   (multipart : photo, nom?, prix?, devise?, boutique_id?, langue?)
router.post("/ia/pub", verifyAuth, upload.single("photo"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Aucune photo reçue" });
  if (!consommerIA(req.user.id)) return res.status(429).json({ error: `Limite de ${MAX_IA_PAR_JOUR} suggestions par jour atteinte` });
  try {
    let nomBoutique = "";
    if (req.body.boutique_id && UUID.test(String(req.body.boutique_id))) {
      const { data: b } = await supabaseAdmin.from("boutiques").select("nom").eq("id", req.body.boutique_id).maybeSingle();
      nomBoutique = b?.nom || "";
    }
    const prix = req.body.prix ? `${req.body.prix} ${req.body.devise || "USD"}` : "";
    const pub = await ecrirePub({
      buffer: req.file.buffer, mime: req.file.mimetype, nom: req.body.nom, prix, boutique: nomBoutique,
      langue: req.body.langue === "sw" ? "sw" : "fr",
      cle: process.env.ANTHROPIC_API_KEY, modele: process.env.ANALYSE_MODELE || MODELE_PAR_DEFAUT,
    });
    res.json(pub);
  } catch (err) {
    if (err instanceof ErreurIA) return res.status(err.statut).json({ error: err.message, reessayer: err.reessayer });
    console.error("[STUDIO] IA", err.message);
    res.status(500).json({ error: "Erreur de l'IA" });
  }
});

// ── Nettoyage : supprime les vidéos expirées (fichier puis ligne) ──
export async function supprimerVideoParUrl(url) {
  try {
    const base = `${process.env.SUPABASE_URL}/storage/v1/object/public/${BUCKET_VIDEOS}/`;
    if (typeof url !== "string" || !url.startsWith(base)) return;
    const chemin = decodeURIComponent(url.slice(base.length).split("?")[0]);
    if (chemin.includes("..")) return;
    await supabaseAdmin.storage.from(BUCKET_VIDEOS).remove([chemin]);
    await supabaseAdmin.from("videos_pub").delete().eq("chemin", chemin);
  } catch (e) { console.error("[STUDIO] suppression vidéo", e.message); }
}

let nettoyageEnCours = false;
export async function nettoyerVideos() {
  if (nettoyageEnCours) return;
  nettoyageEnCours = true;
  try {
    for (let tour = 0; tour < 10; tour++) {
      const { data } = await supabaseAdmin.from("videos_pub").select("id, chemin").lt("expire_le", new Date().toISOString()).limit(100);
      if (!data?.length) break;
      const { error } = await supabaseAdmin.storage.from(BUCKET_VIDEOS).remove(data.map((v) => v.chemin));
      if (error) { console.error("[STUDIO] nettoyage", error.message); break; }
      await supabaseAdmin.from("videos_pub").delete().in("id", data.map((v) => v.id));
    }
  } catch (e) { console.error("[STUDIO] nettoyage", e.message); }
  nettoyageEnCours = false;
}
setTimeout(nettoyerVideos, 60 * 1000).unref?.();
setInterval(nettoyerVideos, 30 * 60 * 1000).unref?.();

export default router;
