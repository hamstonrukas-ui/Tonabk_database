// Réserve d'articles (admin principal) : photos compressées sur Supabase Storage, IA pour nom/description,
// stock aléatoire, puis envoi dans une boutique. Tant qu'un article est dans la réserve, il n'apparaît pas dans l'application.
import express from "express";
import { randomUUID } from "crypto";
import { verifyAuth, supabaseAdmin } from "../middleware/verifyAuth.js";
import { analyserPhoto, ErreurIA, MODELE_PAR_DEFAUT } from "../lib/analysePhoto.js";

const router = express.Router();
const BUCKET = "articles";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LOT = 100;
const TYPES = ["habit", "pantalon", "soulier", "autre"];

const estAdmin = (req) => req.user.app_metadata?.role === "admin" || req.user.user_metadata?.role === "admin";
const admin = (req, res, next) => (estAdmin(req) ? next() : res.status(403).json({ error: "Réservé à l'admin principal" }));
router.use(verifyAuth, admin);

let cacheSC = { t: 0, ids: new Set() };
async function sousCategoriesValides() {
  if (Date.now() - cacheSC.t < 5 * 60 * 1000) return cacheSC.ids;
  const { data } = await supabaseAdmin.from("sous_categories").select("id").eq("actif", true).limit(2000);
  cacheSC = { t: Date.now(), ids: new Set((data || []).map((x) => x.id)) };
  return cacheSC.ids;
}
const scValide = async (id) => (id && (await sousCategoriesValides()).has(id) ? id : null);

const idsValides = (ids) => (Array.isArray(ids) ? [...new Set(ids.filter((i) => UUID.test(String(i))))] : []);
const coupe = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

const ajouterTailles = (description, type, tailles) => {
  const t = coupe(String(tailles?.[type] || ""), 120);
  if (!t) return description;
  const base = String(description || "").split("\n").filter((l) => !/^\s*(tailles?|pointures?)\b.*:/i.test(l)).join("\n").trim();
  return `${base}\n\n${type === "soulier" ? "Pointures disponibles" : "Tailles disponibles"} : ${t}`.trim().slice(0, 900);
};

// Crée le produit visible dans l'application à partir d'un article de la réserve, puis le marque « assigne ».
async function publierArticle(a, boutique_id, tailles) {
  if (!a.nom || !(Number(a.prix) > 0)) return { ok: false, raison: "nom manquant" };
  const { data: p, error: e } = await supabaseAdmin.from("produits").insert({
    boutique_id, nom: a.nom, prix: a.prix, devise: a.devise || "USD", stock: a.stock ?? null,
    description: tailles ? ajouterTailles(a.description, a.type_article || "autre", tailles) : a.description,
    photo_url: a.photo_url, photo_thumb_url: a.thumb_url,
    prix_gros: a.prix_gros || null, quantite_min_gros: a.prix_gros ? a.quantite_min_gros || null : null,
    sous_categorie_id: await scValide(a.sous_categorie_id),
  }).select("id").single();
  if (e) return { ok: false, raison: e.message };
  await supabaseAdmin.from("articles_reserve").update({ statut: "assigne", boutique_id, produit_id: p.id, updated_at: new Date().toISOString() }).eq("id", a.id);
  return { ok: true };
}

// POST /api/reserve/preparer   { lignes: [{ prix, devise }] }
// Crée les articles (statut « envoi ») et renvoie les adresses d'envoi directes vers Supabase (rien ne passe par Render).
router.post("/preparer", async (req, res) => {
  const lignes = Array.isArray(req.body?.lignes) ? req.body.lignes.slice(0, MAX_LOT) : [];
  if (!lignes.length) return res.status(400).json({ error: "Aucune photo" });
  // Publication directe : l'article ira dans cette boutique dès que ses photos sont envoyées (il ne reste pas dans la réserve)
  let boutiqueDirecte = null;
  if (req.body?.boutique_id) {
    if (!UUID.test(String(req.body.boutique_id))) return res.status(400).json({ error: "Boutique invalide" });
    const { data: bq } = await supabaseAdmin.from("boutiques").select("id").eq("id", req.body.boutique_id).maybeSingle();
    if (!bq) return res.status(404).json({ error: "Boutique introuvable" });
    boutiqueDirecte = bq.id;
    if (lignes.some((l) => !coupe(l?.nom, 120))) return res.status(400).json({ error: "Le nom est obligatoire pour publier directement" });
  }
  const sortie = [];
  for (const l of lignes) {
    const prix = Number(l?.prix);
    if (!(prix > 0)) return res.status(400).json({ error: "Chaque article doit avoir un prix" });
    const id = randomUUID();
    const ext = l?.format === "jpg" ? "jpg" : "webp";
    const base = `reserve/${id}`;
    const [a, b] = await Promise.all([
      supabaseAdmin.storage.from(BUCKET).createSignedUploadUrl(`${base}.${ext}`),
      supabaseAdmin.storage.from(BUCKET).createSignedUploadUrl(`${base}-t.${ext}`),
    ]);
    if (a.error || b.error) { console.error("[RESERVE] url d'envoi", (a.error || b.error).message); return res.status(500).json({ error: "Stockage indisponible, réessayez" }); }
    const urlA = supabaseAdmin.storage.from(BUCKET).getPublicUrl(`${base}.${ext}`).data.publicUrl;
    const urlB = supabaseAdmin.storage.from(BUCKET).getPublicUrl(`${base}-t.${ext}`).data.publicUrl;
    const pg = Number(l?.prix_gros), qg = parseInt(l?.quantite_min_gros, 10), st = parseInt(l?.stock, 10);
    const { error } = await supabaseAdmin.from("articles_reserve").insert({
      id, statut: "envoi", prix, devise: l?.devise === "CDF" ? "CDF" : "USD",
      nom: coupe(l?.nom, 120) || null, description: coupe(l?.description, 900) || null,
      type_article: TYPES.includes(l?.type_article) ? l.type_article : null,
      stock: Number.isFinite(st) && st >= 0 ? st : null,
      prix_gros: pg > 0 ? pg : null, quantite_min_gros: pg > 0 && qg > 0 ? qg : null,
      sous_categorie_id: await scValide(l?.sous_categorie_id), boutique_id: boutiqueDirecte,
      photo_path: `${base}.${ext}`, thumb_path: `${base}-t.${ext}`, photo_url: urlA, thumb_url: urlB, auteur_id: req.user.id,
    });
    if (error) { console.error("[RESERVE] insert", error.message); return res.status(500).json({ error: error.message }); }
    sortie.push({ id, photo: { path: `${base}.${ext}`, token: a.data.token }, thumb: { path: `${base}-t.${ext}`, token: b.data.token } });
  }
  res.json({ articles: sortie });
});

// POST /api/reserve/finaliser   { ids, poids, tailles? } — l'envoi des images a réussi.
// Les articles créés avec une boutique (publication directe) sont aussitôt publiés dans l'application.
router.post("/finaliser", async (req, res) => {
  const ids = idsValides(req.body?.ids);
  if (!ids.length) return res.status(400).json({ error: "Aucun article" });
  const poids = req.body?.poids && typeof req.body.poids === "object" ? req.body.poids : {};
  let publies = 0, boutique = null;
  const ignores = [];
  for (const id of ids) {
    const { data: a } = await supabaseAdmin.from("articles_reserve").update({ statut: "brouillon", poids_ko: Number(poids[id]) || null, updated_at: new Date().toISOString() }).eq("id", id).eq("statut", "envoi").select("*").maybeSingle();
    if (a?.boutique_id) {
      const r = await publierArticle(a, a.boutique_id, req.body?.tailles);
      if (r.ok) publies++; else ignores.push({ id, raison: r.raison });
      boutique = a.boutique_id;
    }
  }
  let nom = null;
  if (boutique) nom = (await supabaseAdmin.from("boutiques").select("nom").eq("id", boutique).maybeSingle()).data?.nom || null;
  res.json({ ok: true, publies, ignores, boutique: nom });
});

// GET /api/reserve?statut=brouillon|assigne
router.get("/", async (req, res) => {
  const statut = req.query.statut === "assigne" ? "assigne" : "brouillon";
  // ménage : envois abandonnés depuis plus d'un jour
  supabaseAdmin.from("articles_reserve").delete().eq("statut", "envoi").lt("created_at", new Date(Date.now() - 24 * 3600e3).toISOString()).then(() => {});
  const { data, error } = await supabaseAdmin.from("articles_reserve").select("*, boutiques(nom)").eq("statut", statut).order("created_at", { ascending: false }).limit(1000);
  if (error) return res.status(500).json({ error: error.message });
  const { count } = await supabaseAdmin.from("articles_reserve").select("id", { count: "exact", head: true }).eq("statut", statut === "assigne" ? "brouillon" : "assigne");
  res.json({ articles: data || [], autre_total: count || 0 });
});

// PATCH /api/reserve/:id  { nom, description, prix, devise, stock, type_article }
router.patch("/:id", async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide" });
  const b = req.body || {}, m = { updated_at: new Date().toISOString() };
  if ("nom" in b) m.nom = coupe(b.nom, 120) || null;
  if ("description" in b) m.description = coupe(b.description, 900) || null;
  if ("prix" in b) { const p = Number(b.prix); if (!(p > 0)) return res.status(400).json({ error: "Prix invalide" }); m.prix = p; }
  if ("devise" in b) m.devise = b.devise === "CDF" ? "CDF" : "USD";
  if ("stock" in b) { const s = parseInt(b.stock, 10); m.stock = Number.isFinite(s) && s >= 0 ? s : null; }
  if ("type_article" in b && TYPES.includes(b.type_article)) m.type_article = b.type_article;
  if ("sous_categorie_id" in b) m.sous_categorie_id = await scValide(b.sous_categorie_id);
  if ("prix_gros" in b) { const g = Number(b.prix_gros); m.prix_gros = g > 0 ? g : null; if (!(g > 0)) m.quantite_min_gros = null; }
  if ("quantite_min_gros" in b) { const q = parseInt(b.quantite_min_gros, 10); m.quantite_min_gros = q > 0 ? q : null; }
  const { data, error } = await supabaseAdmin.from("articles_reserve").update(m).eq("id", req.params.id).eq("statut", "brouillon").select("*, boutiques(nom)").single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// POST /api/reserve/lot  { ids, champs: { nom?, description?, prix?, prix_gros?, quantite_min_gros?, type_article? } }
// Applique la même valeur à tous les articles choisis.
router.post("/lot", async (req, res) => {
  const ids = idsValides(req.body?.ids), c = req.body?.champs || {};
  if (!ids.length) return res.status(400).json({ error: "Aucun article choisi" });
  const m = { updated_at: new Date().toISOString() };
  if (coupe(c.nom, 120)) m.nom = coupe(c.nom, 120);
  if (coupe(c.description, 900)) m.description = coupe(c.description, 900);
  if (Number(c.prix) > 0) m.prix = Number(c.prix);
  if (Number(c.prix_gros) > 0) { m.prix_gros = Number(c.prix_gros); m.quantite_min_gros = parseInt(c.quantite_min_gros, 10) > 0 ? parseInt(c.quantite_min_gros, 10) : null; }
  if (TYPES.includes(c.type_article)) m.type_article = c.type_article;
  if (c.sous_categorie_id && (await scValide(c.sous_categorie_id))) m.sous_categorie_id = c.sous_categorie_id;
  if (Object.keys(m).length === 1) return res.status(400).json({ error: "Rien à appliquer : remplissez au moins un champ" });
  const { error } = await supabaseAdmin.from("articles_reserve").update(m).in("id", ids).eq("statut", "brouillon");
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true, modifies: ids.length });
});

// POST /api/reserve/stock-aleatoire  { ids, min, max }
router.post("/stock-aleatoire", async (req, res) => {
  const ids = idsValides(req.body?.ids);
  const min = Math.max(0, parseInt(req.body?.min, 10) || 0), max = Math.min(10000, parseInt(req.body?.max, 10) || 0);
  if (!ids.length || max < min || max < 1) return res.status(400).json({ error: "Choisissez des articles et un stock minimum et maximum valides" });
  const stocks = {};
  for (const id of ids) {
    const s = min + Math.floor(Math.random() * (max - min + 1));
    await supabaseAdmin.from("articles_reserve").update({ stock: s, updated_at: new Date().toISOString() }).eq("id", id).eq("statut", "brouillon");
    stocks[id] = s;
  }
  res.json({ stocks });
});

// Garde-fou de coût IA
const MAX_IA_JOUR = Number(process.env.ANALYSE_MAX_PAR_JOUR) || 1500;
let jourIA = "", nbIA = 0;
const consommerIA = () => { const j = new Date().toISOString().slice(0, 10); if (j !== jourIA) { jourIA = j; nbIA = 0; } return ++nbIA <= MAX_IA_JOUR; };

// POST /api/reserve/:id/analyser  { garder_nom? } — l'IA regarde la photo et écrit nom + description
router.post("/:id/analyser", async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide" });
  if (!consommerIA()) return res.status(429).json({ error: `Limite de ${MAX_IA_JOUR} analyses par jour atteinte` });
  const { data: a } = await supabaseAdmin.from("articles_reserve").select("*").eq("id", req.params.id).eq("statut", "brouillon").maybeSingle();
  if (!a) return res.status(404).json({ error: "Article introuvable" });
  try {
    const img = await fetch(a.photo_url);
    if (!img.ok) throw new ErreurIA("Photo introuvable dans le stockage", 502);
    const buffer = Buffer.from(await img.arrayBuffer());
    let sousCategories = [];
    if (UUID.test(String(req.body?.categorie_id || ""))) {
      const { data: sc } = await supabaseAdmin.from("sous_categories").select("id, nom").eq("categorie_id", req.body.categorie_id).eq("actif", true).order("ordre").limit(200);
      sousCategories = sc || [];
    }
    const r = await analyserPhoto({ sousCategories, buffer, mime: a.photo_path.endsWith(".jpg") ? "image/jpeg" : "image/webp", contexte: req.body?.garder_nom && a.nom ? `Nom donné : ${a.nom}` : "", cle: process.env.ANTHROPIC_API_KEY, modele: process.env.ANALYSE_MODELE || MODELE_PAR_DEFAUT });
    const maj = {
      nom: req.body?.garder_nom && a.nom ? a.nom : r.titre || a.nom,
      description: r.description || a.description,
      type_article: TYPES.includes(r.type_article) ? r.type_article : "autre",
      ...(r.sous_categorie_id ? { sous_categorie_id: r.sous_categorie_id } : {}),
      ia_fait: !!r.utilisable, updated_at: new Date().toISOString(),
    };
    const { data, error } = await supabaseAdmin.from("articles_reserve").update(maj).eq("id", a.id).select("*, boutiques(nom)").single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ ...data, qualite: r.qualite, probleme: r.probleme, utilisable: r.utilisable });
  } catch (err) {
    if (err instanceof ErreurIA) return res.status(err.statut).json({ error: err.message, reessayer: err.reessayer });
    console.error("[RESERVE] analyse", err);
    res.status(500).json({ error: "Erreur d'analyse" });
  }
});

// POST /api/reserve/assigner  { ids, boutique_id, tailles? }  — envoie les articles dans la boutique (ils deviennent visibles)
router.post("/assigner", async (req, res) => {
  const ids = idsValides(req.body?.ids);
  const { boutique_id } = req.body || {};
  if (!ids.length) return res.status(400).json({ error: "Aucun article choisi" });
  if (!UUID.test(String(boutique_id || ""))) return res.status(400).json({ error: "Boutique invalide" });
  const { data: b } = await supabaseAdmin.from("boutiques").select("id, nom").eq("id", boutique_id).maybeSingle();
  if (!b) return res.status(404).json({ error: "Boutique introuvable" });
  const { data: arts, error } = await supabaseAdmin.from("articles_reserve").select("*").in("id", ids).eq("statut", "brouillon");
  if (error) return res.status(500).json({ error: error.message });

  const ignores = [];
  let envoyes = 0;
  for (const a of arts || []) {
    const r = await publierArticle(a, boutique_id, req.body?.tailles);
    if (r.ok) envoyes++; else ignores.push({ id: a.id, raison: r.raison });
  }
  res.json({ envoyes, ignores, boutique: b.nom });
});

// POST /api/reserve/supprimer  { ids }  — uniquement les articles encore dans la réserve
router.post("/supprimer", async (req, res) => {
  const ids = idsValides(req.body?.ids);
  const { data: arts } = await supabaseAdmin.from("articles_reserve").select("id, photo_path, thumb_path").in("id", ids).neq("statut", "assigne");
  if (!arts?.length) return res.json({ supprimes: 0 });
  await supabaseAdmin.storage.from(BUCKET).remove(arts.flatMap((a) => [a.photo_path, a.thumb_path]));
  await supabaseAdmin.from("articles_reserve").delete().in("id", arts.map((a) => a.id));
  res.json({ supprimes: arts.length });
});

export default router;
