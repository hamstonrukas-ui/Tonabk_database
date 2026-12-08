// Baisser d'un coup les prix en gros d'une boutique (avec aperçu avant, et annulation possible ensuite).
import express from "express";
import { randomUUID } from "crypto";
import { verifyAuth, supabaseAdmin } from "../middleware/verifyAuth.js";

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const estAdmin = (req) => req.user.app_metadata?.role === "admin" || req.user.user_metadata?.role === "admin";
const estFrancs = (d) => ["CDF", "FC"].includes(String(d || "").toUpperCase());

router.use(verifyAuth, (req, res, next) => (estAdmin(req) ? next() : res.status(403).json({ error: "Réservé à l'admin" })));

// Boutiques qui ont au moins un article avec un prix en gros
router.get("/boutiques", async (_req, res) => {
  const { data, error } = await supabaseAdmin.from("produits").select("boutique_id, boutiques(nom)").gt("prix_gros", 0).limit(10000);
  if (error) return res.status(500).json({ error: error.message });
  const m = new Map();
  for (const p of data || []) {
    if (!m.has(p.boutique_id)) m.set(p.boutique_id, { id: p.boutique_id, nom: p.boutiques?.nom || "(boutique)", nb: 0 });
    m.get(p.boutique_id).nb++;
  }
  res.json([...m.values()].sort((a, b) => a.nom.localeCompare(b.nom)));
});

// Calcule le nouveau prix en gros de chaque article (sans rien modifier)
async function calculer(body) {
  const { boutique_id, mode } = body || {};
  const valeur = Number(body?.valeur);
  if (!UUID.test(boutique_id || "")) return { erreur: "Choisissez une boutique" };
  if (mode === "baisse") { if (!(valeur >= 1 && valeur <= 90)) return { erreur: "La baisse doit être entre 1 % et 90 %" }; }
  else if (mode === "ratio") { if (!(valeur >= 10 && valeur <= 99)) return { erreur: "Le prix en gros doit être entre 10 % et 99 % du prix normal" }; }
  else return { erreur: "Choisissez comment calculer" };

  const { data, error } = await supabaseAdmin.from("produits")
    .select("id, nom, prix, devise, prix_gros").eq("boutique_id", boutique_id).gt("prix_gros", 0).limit(5000);
  if (error) return { erreur: error.message };

  const lignes = (data || []).map((p) => {
    const prix = Number(p.prix), ancien = Number(p.prix_gros);
    let nouveau = mode === "baisse" ? ancien * (1 - valeur / 100) : prix * (valeur / 100);
    let plafonne = false;
    // un prix en gros ne doit jamais atteindre le prix normal
    if (prix > 0 && nouveau >= prix) { nouveau = prix * 0.9; plafonne = true; }
    nouveau = estFrancs(p.devise) ? Math.round(nouveau) : Math.round(nouveau * 100) / 100;
    return { id: p.id, nom: p.nom, devise: p.devise || "USD", prix, ancien, nouveau, plafonne, change: nouveau !== ancien };
  });
  return { lignes };
}

router.post("/apercu", async (req, res) => {
  const r = await calculer(req.body);
  if (r.erreur) return res.status(400).json({ error: r.erreur });
  const modifs = r.lignes.filter((l) => l.change);
  res.json({
    total: r.lignes.length, a_modifier: modifs.length, plafonnes: modifs.filter((l) => l.plafonne).length,
    exemples: modifs.slice(0, 10),
  });
});

router.post("/appliquer", async (req, res) => {
  const r = await calculer(req.body);
  if (r.erreur) return res.status(400).json({ error: r.erreur });
  const modifs = r.lignes.filter((l) => l.change);
  if (!modifs.length) return res.json({ ok: true, modifies: 0 });

  // Sauvegarde d'abord (pour pouvoir annuler) : si elle échoue, on ne modifie rien
  const batch = randomUUID();
  const { error: eh } = await supabaseAdmin.from("prix_gros_historique").insert(
    modifs.map((l) => ({ batch_id: batch, boutique_id: req.body.boutique_id, produit_id: l.id, ancien: l.ancien, nouveau: l.nouveau, par: req.user.id }))
  );
  if (eh) return res.status(500).json({ error: `Sauvegarde impossible (avez-vous exécuté prix-gros.sql ?) : ${eh.message}` });

  let faits = 0; const echecs = [];
  for (let i = 0; i < modifs.length; i += 25) {
    const lot = modifs.slice(i, i + 25);
    const rs = await Promise.all(lot.map((l) => supabaseAdmin.from("produits").update({ prix_gros: l.nouveau }).eq("id", l.id)));
    rs.forEach((x, k) => (x.error ? echecs.push(lot[k].nom) : faits++));
  }
  res.json({ ok: true, modifies: faits, echecs: echecs.length, batch_id: batch });
});

// Dernière modification en masse (pour proposer « Annuler »)
router.get("/dernier", async (_req, res) => {
  const { data } = await supabaseAdmin.from("prix_gros_historique").select("batch_id, boutique_id, created_at").eq("annule", false).order("created_at", { ascending: false }).limit(1);
  const d = data?.[0];
  if (!d) return res.json(null);
  const { count } = await supabaseAdmin.from("prix_gros_historique").select("id", { count: "exact", head: true }).eq("batch_id", d.batch_id);
  const { data: b } = d.boutique_id ? await supabaseAdmin.from("boutiques").select("nom").eq("id", d.boutique_id).maybeSingle() : { data: null };
  res.json({ batch_id: d.batch_id, boutique: b?.nom || null, nb: count || 0, date: d.created_at });
});

router.post("/annuler", async (req, res) => {
  if (!UUID.test(req.body?.batch_id || "")) return res.status(400).json({ error: "Identifiant invalide" });
  const { data: lignes, error } = await supabaseAdmin.from("prix_gros_historique").select("id, produit_id, ancien").eq("batch_id", req.body.batch_id).eq("annule", false).limit(10000);
  if (error) return res.status(500).json({ error: error.message });
  let faits = 0;
  for (let i = 0; i < (lignes || []).length; i += 25) {
    const lot = lignes.slice(i, i + 25);
    const rs = await Promise.all(lot.map((l) => supabaseAdmin.from("produits").update({ prix_gros: l.ancien }).eq("id", l.produit_id)));
    rs.forEach((x) => { if (!x.error) faits++; });
  }
  await supabaseAdmin.from("prix_gros_historique").update({ annule: true }).eq("batch_id", req.body.batch_id);
  res.json({ ok: true, restaures: faits });
});

export default router;
