import express from "express";
import { verifyAuth, supabaseAdmin } from "../middleware/verifyAuth.js";
import { creneaux, jourLocal } from "../lib/maliAuto.js";
import { lireConfigSoldes, tickSoldes } from "../lib/soldesAuto.js";

const router = express.Router();
const estAdmin = (req) => req.user.app_metadata?.role === "admin" || req.user.user_metadata?.role === "admin";
const entier = (v, min, max, defaut) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : defaut; };

router.use(verifyAuth, (req, res, next) => (estAdmin(req) ? next() : res.status(403).json({ error: "Réservé à l'admin principal" })));

router.get("/", async (_req, res) => {
  const cfg = await lireConfigSoldes();
  const jour = jourLocal();
  const { data: journal } = await supabaseAdmin.from("soldes_auto_journal").select("id, boutique_id, solde_id, created_at, boutiques(nom)").eq("jour", jour).order("created_at");
  const ids = (journal || []).map((j) => j.solde_id).filter(Boolean);
  const { data: soldes } = ids.length ? await supabaseAdmin.from("soldes").select("id, titre, photo_url, prix_normal, prix_solde, devise, quantite, expire_le").in("id", ids) : { data: [] };
  const parId = new Map((soldes || []).map((s) => [s.id, s]));
  res.json({
    config: cfg, jour,
    planning: creneaux(jour, cfg.soldes_par_jour, cfg.heure_debut, cfg.heure_fin),
    journal: (journal || []).map((j) => ({ ...j, solde: parId.get(j.solde_id) || null })),
  });
});

router.put("/config", async (req, res) => {
  const b = req.body || {};
  const debut = entier(b.heure_debut, 0, 23, 8);
  const fin = entier(b.heure_fin, 1, 24, 20);
  if (fin <= debut) return res.status(400).json({ error: "L'heure de fin doit être après l'heure de début" });
  const ligne = {
    id: 1, actif: !!b.actif,
    soldes_par_jour: entier(b.soldes_par_jour, 10, 40, 10), // au moins 10 par jour
    heure_debut: debut, heure_fin: fin,
    reduction_pct: entier(b.reduction_pct, 5, 90, 30),
    modifie_par: req.user.id, updated_at: new Date().toISOString(),
  };
  const { error } = await supabaseAdmin.from("soldes_auto_config").upsert(ligne);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true, config: ligne });
});

router.post("/publier-maintenant", async (_req, res) => {
  const r = await tickSoldes({ force: true });
  if (r.statut === "erreur") return res.status(400).json({ error: r.message });
  res.json(r);
});

export default router;
