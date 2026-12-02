// Catalogue vivant : articles réels des boutiques actives (prix affichés), pour répondre « combien coûte une veste ? »
import { supabaseAdmin } from "../middleware/verifyAuth.js";
import { motsCles, normaliser } from "./tonaIA.js";

let cache = { t: 0, articles: [], geo: "", tGeo: 0 };
const DUREE = 5 * 60 * 1000;

export async function chargerArticles() {
  if (Date.now() - cache.t < DUREE && cache.articles.length) return cache.articles;
  const tout = [];
  for (let from = 0; from < 30000; from += 1000) {
    const { data, error } = await supabaseAdmin
      .from("produits")
      .select("id, nom, prix, devise, stock, prix_gros, photo_thumb_url, boutiques!inner(nom, quartier, commune, ville, statut)")
      .eq("boutiques.statut", "actif").order("id").range(from, from + 999);
    if (error) { console.error("[TONA-IA] catalogue", error.message); break; }
    tout.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  if (tout.length) cache = { ...cache, t: Date.now(), articles: tout.map((a) => ({ ...a, _n: normaliser(a.nom), _b: normaliser(a.boutiques?.nom) })) };
  return cache.articles;
}

export function chercherArticles(articles, question, max = 15) {
  const mots = motsCles(question);
  if (!mots.length) return null;
  const notes = [];
  for (const a of articles) {
    let n = 0;
    for (const m of mots) { if (a._n.includes(m)) n += 5; else if (a._b.includes(m)) n += 1; }
    if (n >= 5) notes.push({ a, n });
  }
  if (!notes.length) return { resume: "aucun article correspondant", lignes: "(aucun article trouvé)", items: [] };
  notes.sort((x, y) => y.n - x.n || Number(x.a.prix) - Number(y.a.prix));
  const prix = {};
  for (const { a } of notes) { const d = a.devise || "USD"; (prix[d] ||= []).push(Number(a.prix)); }
  const fourchette = Object.entries(prix).map(([d, v]) => `${Math.min(...v)} à ${Math.max(...v)} ${d}`).join(" ; ");
  const top = notes.slice(0, max).map((x) => x.a);
  const lignes = top.map((a, i) => `[${i + 1}] ${a.nom} — ${a.prix} ${a.devise || "USD"}${a.prix_gros ? ` (prix de gros ${a.prix_gros})` : ""}${a.stock != null ? ` — stock ${a.stock}` : ""} — boutique ${a.boutiques?.nom || "?"}${[a.boutiques?.quartier, a.boutiques?.commune].filter(Boolean).length ? `, ${[a.boutiques.quartier, a.boutiques.commune].filter(Boolean).join(", ")}` : ""}`).join("\n");
  return {
    resume: `${notes.length} article(s) correspondent, prix affichés de ${fourchette}; voici les ${top.length} premiers`,
    lignes,
    items: top.map((a, i) => ({ ref: i + 1, id: a.id, nom: a.nom, prix: a.prix, devise: a.devise || "USD", boutique: a.boutiques?.nom || "", photo: a.photo_thumb_url || null })),
  };
}

// Communes → quartiers réellement saisis par les boutiques et les maisons
export async function quartiersConnus() {
  if (Date.now() - cache.tGeo < 10 * 60 * 1000) return cache.geo;
  const [b, m] = await Promise.all([
    supabaseAdmin.from("boutiques").select("commune, quartier").eq("statut", "actif").limit(3000),
    supabaseAdmin.from("maisons").select("commune, quartier").limit(3000),
  ]);
  const par = new Map();
  for (const r of [...(b.data || []), ...(m.data || [])]) {
    const c = (r.commune || "").trim(), q = (r.quartier || "").trim();
    if (!q || q.length > 40) continue;
    const k = c || "commune non précisée";
    if (!par.has(k)) par.set(k, new Set());
    par.get(k).add(q);
  }
  const txt = [...par.entries()].slice(0, 12).map(([c, qs]) => `${c} : ${[...qs].slice(0, 40).join(", ")}`).join(" | ");
  cache.geo = txt; cache.tGeo = Date.now();
  return txt;
}
