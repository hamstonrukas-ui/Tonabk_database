import express from "express";
import { verifyAuth, supabaseAdmin } from "../middleware/verifyAuth.js";

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IDS = 300;

function estAdmin(req) {
  return req.user.app_metadata?.role === "admin" || req.user.user_metadata?.role === "admin";
}
// Réservé à l'admin principal
router.use(verifyAuth, (req, res, next) => {
  if (!estAdmin(req)) return res.status(403).json({ error: "Réservé à l'administrateur principal" });
  next();
});

const arrondi = (n, devise) => (devise === "CDF" ? Math.round(n) : Math.round(n * 100) / 100);

// Filtres : boutiques + rayons
router.get("/filtres", async (_req, res) => {
  const [b, s] = await Promise.all([
    supabaseAdmin.from("boutiques").select("id, nom").order("nom").limit(1000),
    supabaseAdmin.from("sous_categories").select("id, parent_id, nom").eq("actif", true).order("ordre"),
  ]);
  if (b.error) return res.status(500).json({ error: b.error.message });
  if (s.error) return res.status(500).json({ error: s.error.message });
  res.json({ boutiques: b.data, sous_categories: s.data });
});

// Liste des articles (recherche + filtres), 60 par page
router.get("/articles", async (req, res) => {
  const { q, boutique_id, sous_categorie_id } = req.query;
  const page = Math.max(0, parseInt(req.query.page) || 0);
  let ids = null;
  if (sous_categorie_id) {
    if (!UUID.test(sous_categorie_id)) return res.status(400).json({ error: "Rayon invalide" });
    const { data } = await supabaseAdmin.from("sous_categories").select("id, parent_id");
    const set = new Set([sous_categorie_id]);
    let grandit = true;
    while (grandit) {
      grandit = false;
      for (const s of data || []) if (s.parent_id && set.has(s.parent_id) && !set.has(s.id)) { set.add(s.id); grandit = true; }
    }
    ids = [...set];
  }
  let rq = supabaseAdmin
    .from("produits")
    .select("id, nom, prix, devise, prix_gros, photo_thumb_url, boutique_id, boutiques(nom)", { count: "exact" })
    .order("nom")
    .range(page * 60, page * 60 + 59);
  if (q && q.trim()) rq = rq.ilike("nom", `%${q.trim().replace(/[%,()]/g, " ")}%`);
  if (boutique_id) {
    if (!UUID.test(boutique_id)) return res.status(400).json({ error: "Boutique invalide" });
    rq = rq.eq("boutique_id", boutique_id);
  }
  if (ids) rq = rq.in("sous_categorie_id", ids);
  const { data, error, count } = await rq;
  if (error) return res.status(500).json({ error: error.message });
  res.json({ articles: data, total: count, page });
});

function valider(body) {
  const { ids, mode } = body;
  const valeur = Number(body.valeur);
  if (!Array.isArray(ids) || ids.length === 0) return "Aucun article coché";
  if (ids.length > MAX_IDS) return `Maximum ${MAX_IDS} articles à la fois`;
  if (!ids.every((i) => typeof i === "string" && UUID.test(i))) return "Identifiants invalides";
  if (mode !== "montant" && mode !== "pourcent") return "Mode invalide";
  if (!Number.isFinite(valeur) || valeur <= 0) return "Valeur invalide";
  if (mode === "pourcent" && valeur > 50) return "Maximum 50 %";
  if (mode === "montant" && valeur > 500) return "Maximum 500";
  return null;
}

// Calcule le nouveau prix d'une ligne ; null + raison si ignorée
function calcul(p, mode, valeur) {
  const prix = Number(p.prix);
  if (!(prix > 0)) return { raison: "prix invalide" };
  let nouveau;
  if (mode === "pourcent") nouveau = prix * (1 - valeur / 100);
  else {
    if (p.devise === "CDF") return { raison: "montant fixe non applicable au CDF (utilisez %)" };
    nouveau = prix - valeur;
  }
  nouveau = arrondi(nouveau, p.devise);
  const plancher = Math.max(p.devise === "CDF" ? 500 : 0.5, prix * 0.5);
  if (nouveau < plancher) return { raison: "baisse trop forte (plus de 50 %)" };
  let gros = p.prix_gros != null ? Number(p.prix_gros) : null;
  if (gros != null && gros >= nouveau) gros = arrondi(nouveau * 0.9, p.devise);
  return { nouveau, gros };
}

router.post("/apercu", async (req, res) => {
  const err = valider(req.body);
  if (err) return res.status(400).json({ error: err });
  const { data, error } = await supabaseAdmin.from("produits").select("id, nom, prix, devise, prix_gros").in("id", req.body.ids);
  if (error) return res.status(500).json({ error: error.message });
  const lignes = data.map((p) => {
    const c = calcul(p, req.body.mode, Number(req.body.valeur));
    return { id: p.id, nom: p.nom, devise: p.devise, ancien: Number(p.prix), nouveau: c.nouveau ?? null, ignore: c.raison || null };
  });
  res.json({ lignes, modifies: lignes.filter((l) => !l.ignore).length, ignores: lignes.filter((l) => l.ignore).length });
});

router.post("/appliquer", async (req, res) => {
  const err = valider(req.body);
  if (err) return res.status(400).json({ error: err });
  const valeur = Number(req.body.valeur);
  const { data, error } = await supabaseAdmin.from("produits").select("id, nom, prix, devise, prix_gros").in("id", req.body.ids);
  if (error) return res.status(500).json({ error: error.message });

  const aFaire = [];
  let ignores = 0;
  for (const p of data) {
    const c = calcul(p, req.body.mode, valeur);
    if (c.raison) { ignores++; continue; }
    aFaire.push({ id: p.id, ancien_prix: Number(p.prix), ancien_gros: p.prix_gros, nouveau_prix: c.nouveau, nouveau_gros: c.gros });
  }
  if (aFaire.length === 0) return res.status(400).json({ error: "Aucun article modifiable (tous ignorés)" });

  // Historique d'abord : sans lui, pas de modification
  const { data: h, error: eh } = await supabaseAdmin
    .from("prix_reductions")
    .insert({ auteur: req.user.id, mode: req.body.mode, valeur, lignes: aFaire })
    .select("id")
    .single();
  if (eh) return res.status(500).json({ error: "Historique impossible (avez-vous exécuté reductions.sql ?) : " + eh.message });

  let ok = 0, echecs = 0;
  for (let i = 0; i < aFaire.length; i += 20) {
    const lot = aFaire.slice(i, i + 20);
    const r = await Promise.all(lot.map((l) =>
      supabaseAdmin.from("produits").update({ prix: l.nouveau_prix, prix_gros: l.nouveau_gros }).eq("id", l.id)
    ));
    r.forEach((x) => (x.error ? echecs++ : ok++));
  }
  res.json({ ok, echecs, ignores, historique_id: h.id });
});

router.get("/dernier", async (_req, res) => {
  const { data } = await supabaseAdmin
    .from("prix_reductions").select("id, created_at, mode, valeur, lignes").eq("annulee", false)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  res.json(data ? { id: data.id, created_at: data.created_at, mode: data.mode, valeur: data.valeur, nb: data.lignes.length } : null);
});

router.post("/annuler", async (req, res) => {
  const { data: h } = await supabaseAdmin
    .from("prix_reductions").select("*").eq("annulee", false)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (!h) return res.status(404).json({ error: "Rien à annuler" });
  let ok = 0, ignores = 0;
  for (const l of h.lignes) {
    // On ne restaure que si le prix n'a pas été changé depuis
    const { data, error } = await supabaseAdmin.from("produits")
      .update({ prix: l.ancien_prix, prix_gros: l.ancien_gros })
      .eq("id", l.id).eq("prix", l.nouveau_prix).select("id");
    if (!error && data && data.length) ok++; else ignores++;
  }
  await supabaseAdmin.from("prix_reductions").update({ annulee: true }).eq("id", h.id);
  res.json({ restaures: ok, ignores });
});

export default router;
