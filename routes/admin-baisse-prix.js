// Baisser d'un montant fixe (en $) le prix de tous les articles d'un type (ex. « Costumes complets »),
// dans toutes les boutiques. Aperçu avant, protections, et annulation possible ensuite. Réservé à l'admin principal.
import express from "express";
import { randomUUID } from "crypto";
import { verifyAuth, supabaseAdmin } from "../middleware/verifyAuth.js";

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const estAdmin = (req) => req.user.app_metadata?.role === "admin" || req.user.user_metadata?.role === "admin";
const estFrancs = (d) => ["CDF", "FC"].includes(String(d || "").toUpperCase());
const PRIX_MIN_RATIO = 0.5;   // un article ne peut jamais perdre plus de la moitié de son prix
const PRIX_MIN = 0.5;         // ni descendre sous 0,5 $
const arrondi = (n) => Math.round(n * 100) / 100;

router.use(verifyAuth, (req, res, next) => (estAdmin(req) ? next() : res.status(403).json({ error: "Réservé à l'administrateur principal" })));

async function lireArbre() {
  const { data, error } = await supabaseAdmin.from("sous_categories").select("id, parent_id, nom").limit(5000);
  if (error) throw new Error(error.message);
  const parId = new Map((data || []).map((c) => [c.id, c]));
  const enfants = new Map();
  for (const c of data || []) {
    if (c.parent_id) { if (!enfants.has(c.parent_id)) enfants.set(c.parent_id, []); enfants.get(c.parent_id).push(c.id); }
  }
  const chemin = (id) => { const noms = []; let c = parId.get(id), g = 0; while (c && g++ < 10) { noms.unshift(c.nom); c = c.parent_id ? parId.get(c.parent_id) : null; } return noms.join(" › "); };
  const descendants = (id) => { const out = [id], pile = [id]; while (pile.length) { for (const e of enfants.get(pile.pop()) || []) { out.push(e); pile.push(e); } } return out; };
  return { parId, chemin, descendants };
}

// Types d'articles avec le nombre d'articles (en comptant les sous-types)
router.get("/types", async (_req, res) => {
  try {
    const arbre = await lireArbre();
    const { data, error } = await supabaseAdmin.from("produits").select("sous_categorie_id, devise").not("sous_categorie_id", "is", null).limit(50000);
    if (error) return res.status(500).json({ error: error.message });
    const propres = new Map(), propresUsd = new Map();
    for (const p of data || []) {
      propres.set(p.sous_categorie_id, (propres.get(p.sous_categorie_id) || 0) + 1);
      if (!estFrancs(p.devise)) propresUsd.set(p.sous_categorie_id, (propresUsd.get(p.sous_categorie_id) || 0) + 1);
    }
    const liste = [];
    for (const id of arbre.parId.keys()) {
      const ids = arbre.descendants(id);
      const nb = ids.reduce((s, i) => s + (propres.get(i) || 0), 0);
      if (nb > 0) liste.push({ id, chemin: arbre.chemin(id), nb, nb_usd: ids.reduce((s, i) => s + (propresUsd.get(i) || 0), 0) });
    }
    liste.sort((a, b) => a.chemin.localeCompare(b.chemin, "fr"));
    res.json(liste);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

async function calculer(body) {
  const { sous_categorie_id } = body || {};
  const montant = Number(body?.montant);
  if (!UUID.test(sous_categorie_id || "")) return { erreur: "Choisissez un type d'article" };
  if (!(montant >= 0.5 && montant <= 500)) return { erreur: "Le montant doit être entre 0,5 $ et 500 $" };
  const arbre = await lireArbre();
  if (!arbre.parId.has(sous_categorie_id)) return { erreur: "Type d'article introuvable" };
  const ids = arbre.descendants(sous_categorie_id);
  const { data, error } = await supabaseAdmin.from("produits")
    .select("id, nom, prix, devise, prix_gros, boutique_id, sous_categorie_id, boutiques(nom)").in("sous_categorie_id", ids).limit(10000);
  if (error) return { erreur: error.message };

  const lignes = [], ignores_cdf = [], ignores_bas = [];
  for (const p of data || []) {
    const prix = Number(p.prix);
    if (!(prix > 0)) continue;
    if (estFrancs(p.devise)) { ignores_cdf.push(p); continue; }
    const nouveau = arrondi(prix - montant);
    if (nouveau < Math.max(PRIX_MIN, prix * PRIX_MIN_RATIO)) { ignores_bas.push({ id: p.id, nom: p.nom, prix, boutique: p.boutiques?.nom || "" }); continue; }
    const gros = Number(p.prix_gros) > 0 ? Number(p.prix_gros) : null;
    // un prix en gros doit rester inférieur au prix normal
    const nouveauGros = gros !== null && gros >= nouveau ? arrondi(nouveau * 0.9) : gros;
    lignes.push({ id: p.id, nom: p.nom, boutique_id: p.boutique_id, boutique: p.boutiques?.nom || "", sous_categorie_id: p.sous_categorie_id, prix, nouveau, gros, nouveauGros, grosChange: gros !== nouveauGros });
  }
  return { lignes, ignores_cdf: ignores_cdf.length, ignores_bas, montant, chemin: arbre.chemin(sous_categorie_id) };
}

router.post("/apercu", async (req, res) => {
  try {
    const r = await calculer(req.body);
    if (r.erreur) return res.status(400).json({ error: r.erreur });
    const boutiques = new Set(r.lignes.map((l) => l.boutique_id));
    res.json({
      type: r.chemin, montant: r.montant, a_modifier: r.lignes.length, boutiques: boutiques.size,
      ignores_cdf: r.ignores_cdf, ignores_bas: r.ignores_bas.length, gros_ajustes: r.lignes.filter((l) => l.grosChange).length,
      exemples: r.lignes.slice(0, 10), exemples_ignores: r.ignores_bas.slice(0, 5),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post("/appliquer", async (req, res) => {
  try {
    const r = await calculer(req.body);
    if (r.erreur) return res.status(400).json({ error: r.erreur });
    if (!r.lignes.length) return res.json({ ok: true, modifies: 0 });
    const batch = randomUUID();
    // Sauvegarde d'abord (pour pouvoir annuler) : si elle échoue, rien n'est modifié
    const { error: eh } = await supabaseAdmin.from("prix_baisses_historique").insert(r.lignes.map((l) => ({
      batch_id: batch, produit_id: l.id, boutique_id: l.boutique_id, sous_categorie_id: l.sous_categorie_id, montant: r.montant,
      ancien_prix: l.prix, nouveau_prix: l.nouveau, ancien_gros: l.gros, nouveau_gros: l.nouveauGros, par: req.user.id,
    })));
    if (eh) return res.status(500).json({ error: `Sauvegarde impossible (avez-vous exécuté baisse-prix.sql ?) : ${eh.message}` });
    let faits = 0; const echecs = [];
    for (let i = 0; i < r.lignes.length; i += 25) {
      const lot = r.lignes.slice(i, i + 25);
      const rs = await Promise.all(lot.map((l) => supabaseAdmin.from("produits").update(l.grosChange ? { prix: l.nouveau, prix_gros: l.nouveauGros } : { prix: l.nouveau }).eq("id", l.id)));
      rs.forEach((x, k) => (x.error ? echecs.push(lot[k].nom) : faits++));
    }
    res.json({ ok: true, modifies: faits, echecs: echecs.length, batch_id: batch });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/dernier", async (_req, res) => {
  try {
    const { data } = await supabaseAdmin.from("prix_baisses_historique").select("batch_id, sous_categorie_id, montant, created_at").eq("annule", false).order("created_at", { ascending: false }).limit(1);
    const d = data?.[0];
    if (!d) return res.json(null);
    const { count } = await supabaseAdmin.from("prix_baisses_historique").select("id", { count: "exact", head: true }).eq("batch_id", d.batch_id);
    const arbre = await lireArbre();
    res.json({ batch_id: d.batch_id, type: arbre.chemin(d.sous_categorie_id) || "type d'article", montant: d.montant, nb: count || 0, date: d.created_at });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Annuler : on ne remet l'ancien prix que si l'article n'a pas été modifié depuis (le vendeur a pu changer son prix entre-temps)
router.post("/annuler", async (req, res) => {
  try {
    if (!UUID.test(req.body?.batch_id || "")) return res.status(400).json({ error: "Identifiant invalide" });
    const { data: lignes, error } = await supabaseAdmin.from("prix_baisses_historique").select("produit_id, ancien_prix, nouveau_prix, ancien_gros").eq("batch_id", req.body.batch_id).eq("annule", false).limit(10000);
    if (error) return res.status(500).json({ error: error.message });
    let faits = 0, changes = 0;
    for (let i = 0; i < (lignes || []).length; i += 25) {
      const lot = lignes.slice(i, i + 25);
      const rs = await Promise.all(lot.map((l) => supabaseAdmin.from("produits").update({ prix: l.ancien_prix, prix_gros: l.ancien_gros }).eq("id", l.produit_id).eq("prix", l.nouveau_prix).select("id")));
      rs.forEach((x) => { if (!x.error && x.data?.length) faits++; else changes++; });
    }
    await supabaseAdmin.from("prix_baisses_historique").update({ annule: true }).eq("batch_id", req.body.batch_id);
    res.json({ ok: true, restaures: faits, deja_modifies: changes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

export default router;
