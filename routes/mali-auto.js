import express from "express";
import { verifyAuth, supabaseAdmin } from "../middleware/verifyAuth.js";
import { creneaux, jourLocal, lireConfig, tick } from "../lib/maliAuto.js";
import { tickSoldes } from "../lib/soldesAuto.js";
import { tickKisakoshi } from "../lib/kisakoshiAuto.js";

const router = express.Router();
const estAdmin = (req) => req.user.app_metadata?.role === "admin" || req.user.user_metadata?.role === "admin";
const entier = (v, min, max, defaut) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : defaut; };

// Déclenchement externe (service de cron gratuit) : garde le serveur éveillé et publie si l'heure est venue.
// Sécurisé par la variable CRON_SECRET (en-tête x-cron-secret ou ?secret=).
router.all("/tick", async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || (req.headers["x-cron-secret"] || req.query.secret) !== secret) return res.status(403).json({ error: "Refusé" });
  res.json({ mali: await tick(), soldes: await tickSoldes(), kisakoshi: await tickKisakoshi() });
});

router.use(verifyAuth, (req, res, next) => (estAdmin(req) ? next() : res.status(403).json({ error: "Réservé à l'admin principal" })));

router.get("/", async (_req, res) => {
  const cfg = await lireConfig();
  const jour = jourLocal();
  const { data: journal } = await supabaseAdmin.from("mali_auto_journal").select("id, boutique_id, nouveaute_id, created_at, boutiques(nom)").eq("jour", jour).order("created_at");
  const ids = (journal || []).map((j) => j.nouveaute_id).filter(Boolean);
  const { data: noms } = ids.length ? await supabaseAdmin.from("nouveautes").select("id, photos, expire_le, texte").in("id", ids) : { data: [] };
  const parId = new Map((noms || []).map((n) => [n.id, n]));
  const planning = creneaux(jour, cfg.publications_par_jour, cfg.heure_debut, cfg.heure_fin);
  res.json({
    config: cfg, jour, planning,
    journal: (journal || []).map((j) => ({ ...j, nouveaute: parId.get(j.nouveaute_id) || null })),
  });
});

router.put("/config", async (req, res) => {
  const b = req.body || {};
  const debut = entier(b.heure_debut, 0, 23, 8);
  const fin = entier(b.heure_fin, 1, 24, 20);
  if (fin <= debut) return res.status(400).json({ error: "L'heure de fin doit être après l'heure de début" });
  const ligne = {
    id: 1, actif: !!b.actif, publications_par_jour: entier(b.publications_par_jour, 1, 30, 5),
    heure_debut: debut, heure_fin: fin, photos_par_publication: entier(b.photos_par_publication, 1, 5, 3),
    legende_auto: b.legende_auto !== false, modifie_par: req.user.id, updated_at: new Date().toISOString(),
  };
  const { error } = await supabaseAdmin.from("mali_auto_config").upsert(ligne);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true, config: ligne });
});

router.post("/publier-maintenant", async (_req, res) => {
  const r = await tick({ force: true });
  if (r.statut === "erreur") return res.status(400).json({ error: r.message });
  res.json(r);
});

export default router;
