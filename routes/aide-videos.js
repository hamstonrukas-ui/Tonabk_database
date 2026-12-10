// Vidéos d'aide par page. Lecture publique ; envoi et gestion par l'équipe d'administration.
import express from "express";
import { randomUUID } from "crypto";
import { verifyAuth, supabaseAdmin } from "../middleware/verifyAuth.js";
import { estAdminSecondaire } from "../middleware/roles.js";

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = /^[a-z0-9_]{2,40}$/;
const EXT = { "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov" };
// Les vidéos sont stockées dans Supabase Storage (bucket public « aide-videos »).
const BUCKET = "aide-videos";
const stock = () => supabaseAdmin.storage.from(BUCKET);
const prefixe = () => `${process.env.SUPABASE_URL}/storage/v1/object/public/${BUCKET}/`;

const estComplet = (req) => req.user.app_metadata?.role === "admin" || req.user.user_metadata?.role === "admin";
const equipe = (req, res, next) => (estComplet(req) || estAdminSecondaire(req) ? next() : res.status(403).json({ error: "Réservé à l'équipe d'administration" }));

// Public : les vidéos actives
router.get("/", async (_req, res) => {
  res.set("Cache-Control", "public, max-age=60");
  const { data, error } = await supabaseAdmin.from("aide_videos").select("id, page_id, titre, url").eq("actif", true).order("ordre").order("created_at");
  if (error) return res.json({ videos: [] });
  res.json({ videos: data || [] });
});

// Public : compter un visionnage (sans compte)
router.post("/:id/vue", async (req, res) => {
  if (!UUID.test(req.params.id)) return res.json({ ok: true });
  const { data } = await supabaseAdmin.from("aide_videos").select("vues").eq("id", req.params.id).maybeSingle();
  if (data) await supabaseAdmin.from("aide_videos").update({ vues: (data.vues || 0) + 1 }).eq("id", req.params.id);
  res.json({ ok: true });
});

// ----- Équipe -----
router.get("/admin", verifyAuth, equipe, async (_req, res) => {
  const { data, error } = await supabaseAdmin.from("aide_videos").select("*").order("page_id").order("ordre").order("created_at");
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

// Étape 1 : le serveur donne une autorisation d'envoi ; le fichier part directement vers Supabase (pas par ce serveur).
router.post("/upload-url", verifyAuth, equipe, async (req, res) => {
  try {
    const ext = EXT[String(req.body?.type || "")];
    if (!ext) return res.status(400).json({ error: "Format non pris en charge (MP4, WebM ou MOV)" });
    const path = `${randomUUID()}.${ext}`;
    const { data, error } = await stock().createSignedUploadUrl(path);
    if (error) return res.status(500).json({ error: `Stockage indisponible : ${error.message}. Vérifiez que le bucket « ${BUCKET} » existe (aide-videos.sql).` });
    res.json({ path, token: data.token, url: stock().getPublicUrl(path).data.publicUrl });
  } catch (e) {
    console.error("Aide upload-url :", e);
    res.status(500).json({ error: "Impossible de préparer l'envoi" });
  }
});

function lire(b) {
  const page_id = String(b?.page_id || "").trim();
  const titre = String(b?.titre || "").trim().slice(0, 80);
  if (!PAGE.test(page_id)) return { erreur: "Choisissez la page concernée" };
  if (!titre) return { erreur: "Donnez un titre à la vidéo" };
  return { ligne: { page_id, titre, ordre: Math.max(0, Math.min(999, parseInt(b?.ordre) || 0)), actif: b?.actif !== false } };
}

router.post("/", verifyAuth, equipe, async (req, res) => {
  const r = lire(req.body);
  if (r.erreur) return res.status(400).json({ error: r.erreur });
  const url = req.body?.url;
  if (typeof url !== "string" || !url.startsWith(prefixe())) return res.status(400).json({ error: "Vidéo invalide : envoyez d'abord le fichier" });
  const { data, error } = await supabaseAdmin.from("aide_videos").insert({ ...r.ligne, url }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json(data);
});

router.put("/:id", verifyAuth, equipe, async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide" });
  const r = lire(req.body);
  if (r.erreur) return res.status(400).json({ error: r.erreur });
  const { data, error } = await supabaseAdmin.from("aide_videos").update(r.ligne).eq("id", req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.delete("/:id", verifyAuth, equipe, async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide" });
  const { data } = await supabaseAdmin.from("aide_videos").select("url").eq("id", req.params.id).maybeSingle();
  await supabaseAdmin.from("aide_videos").delete().eq("id", req.params.id);
  if (data?.url?.startsWith(prefixe())) stock().remove([data.url.slice(prefixe().length)]).catch(() => {});
  res.json({ ok: true });
});

export default router;
