import express from "express";
import { verifyAuth, supabaseAdmin } from "../middleware/verifyAuth.js";
import { creneaux, jourLocal } from "../lib/maliAuto.js";
import { lireConfigKisa, tickKisakoshi, lireArbre, suggererRecette } from "../lib/kisakoshiAuto.js";

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const estAdmin = (req) => req.user.app_metadata?.role === "admin" || req.user.user_metadata?.role === "admin";
const entier = (v, min, max, defaut) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : defaut; };

router.use(verifyAuth, (req, res, next) => (estAdmin(req) ? next() : res.status(403).json({ error: "Réservé à l'admin principal" })));

router.get("/", async (_req, res) => {
  const cfg = await lireConfigKisa();
  const jour = jourLocal();
  const [{ data: recettes }, { data: journal }, arbre] = await Promise.all([
    supabaseAdmin.from("kisa_auto_recettes").select("*").order("created_at"),
    supabaseAdmin.from("kisa_auto_journal").select("id, recette_id, kisakoshi_id, created_at").eq("jour", jour).order("created_at"),
    lireArbre(),
  ]);
  const ids = (journal || []).map((j) => j.kisakoshi_id).filter(Boolean);
  const { data: valises } = ids.length ? await supabaseAdmin.from("kisakoshi").select("id, contenu, prix, devise, photos, genre, sources, expire_le").in("id", ids) : { data: [] };
  const parId = new Map((valises || []).map((v) => [v.id, v]));
  res.json({
    config: cfg, jour, recettes: recettes || [], arbre,
    planning: creneaux(jour, cfg.valises_par_jour, cfg.heure_debut, cfg.heure_fin),
    journal: (journal || []).map((j) => ({ ...j, valise: parId.get(j.kisakoshi_id) || null })),
  });
});

router.put("/config", async (req, res) => {
  const b = req.body || {};
  const debut = entier(b.heure_debut, 0, 23, 8);
  const fin = entier(b.heure_fin, 1, 24, 20);
  if (fin <= debut) return res.status(400).json({ error: "L'heure de fin doit être après l'heure de début" });
  const ligne = {
    id: 1, actif: !!b.actif,
    valises_par_jour: entier(b.valises_par_jour, 1, 30, 4),
    heure_debut: debut, heure_fin: fin,
    reduction_pct: entier(b.reduction_pct, 0, 60, 10),
    duree_jours: entier(b.duree_jours, 1, 14, 3),
    max_actives: entier(b.max_actives, 1, 60, 12),
    meme_boutique: !!b.meme_boutique,
    modifie_par: req.user.id, updated_at: new Date().toISOString(),
  };
  const { error } = await supabaseAdmin.from("kisa_auto_config").upsert(ligne);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true, config: ligne });
});

function lireRecette(b) {
  const nom = String(b?.nom || "").trim().slice(0, 60);
  const genre = String(b?.genre || "").trim().slice(0, 30);
  const slots = (Array.isArray(b?.creneaux) ? b.creneaux : []).slice(0, 8).map((s) => ({
    label: String(s?.label || "").trim().slice(0, 40),
    qte: entier(s?.qte, 1, 5, 1),
    sous_categorie_ids: (Array.isArray(s?.sous_categorie_ids) ? s.sous_categorie_ids : []).filter((x) => UUID.test(x)).slice(0, 120),
  }));
  if (!nom || !genre) return { erreur: "Donnez un nom et un genre à la recette" };
  if (!slots.length || slots.some((s) => !s.label || !s.sous_categorie_ids.length)) return { erreur: "Chaque créneau a besoin d'un nom et d'au moins une rubrique" };
  return { ligne: { nom, genre, creneaux: slots, actif: b.actif !== false } };
}

router.post("/recettes", async (req, res) => {
  const r = lireRecette(req.body);
  if (r.erreur) return res.status(400).json({ error: r.erreur });
  const { data, error } = await supabaseAdmin.from("kisa_auto_recettes").insert(r.ligne).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json(data);
});

router.put("/recettes/:id", async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide" });
  const r = lireRecette(req.body);
  if (r.erreur) return res.status(400).json({ error: r.erreur });
  const { data, error } = await supabaseAdmin.from("kisa_auto_recettes").update(r.ligne).eq("id", req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.put("/recettes/:id/actif", async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide" });
  const { error } = await supabaseAdmin.from("kisa_auto_recettes").update({ actif: !!req.body?.actif }).eq("id", req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

router.delete("/recettes/:id", async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide" });
  const { error } = await supabaseAdmin.from("kisa_auto_recettes").delete().eq("id", req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

router.post("/suggerer", async (req, res) => {
  const genre = String(req.body?.genre || "Femme");
  res.json({ genre, ...suggererRecette(genre, await lireArbre()) });
});

router.post("/publier-maintenant", async (req, res) => {
  const recetteId = UUID.test(req.body?.recette_id || "") ? req.body.recette_id : undefined;
  const r = await tickKisakoshi({ force: true, recetteId });
  if (r.statut === "erreur") return res.status(400).json({ error: r.message });
  res.json(r);
});

export default router;
