// Mali mupya automatique : chaque jour, N publications à des heures différentes.
// À chaque publication : une boutique active tirée au hasard + quelques photos au hasard parmi ses articles.
import { supabaseAdmin } from "../middleware/verifyAuth.js";

const DECALAGE_H = 2;            // Africa/Lubumbashi (UTC+2, sans changement d'heure)
const DUREE_H = 48;              // durée d'une nouveauté (comme les publications manuelles)
const ECART_MIN_MS = 20 * 60000; // pas deux publications automatiques à moins de 20 min
const MAX_ACTIVES = 10;          // même limite par boutique que les publications manuelles

export const jourLocal = (ms = Date.now()) => new Date(ms + DECALAGE_H * 3600e3).toISOString().slice(0, 10);

function hasard(cle) { // nombre stable entre 0 et 1 pour une clé (même planning après un redémarrage)
  let h = 2166136261;
  for (const c of String(cle)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  h ^= h >>> 16; h = Math.imul(h, 2246822507); h ^= h >>> 13; h = Math.imul(h, 3266489909); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// Heures de publication du jour : la plage est découpée en N tranches, une publication à un moment variable de chaque tranche
export function creneaux(jour, n, debut, fin) {
  const [a, m, j] = jour.split("-").map(Number);
  const minuit = Date.UTC(a, m - 1, j) - DECALAGE_H * 3600e3;
  const pas = ((fin - debut) * 60) / n;
  return Array.from({ length: n }, (_, i) => minuit + (debut * 60 + pas * (i + 0.15 + 0.7 * hasard(`${jour}:${i}`))) * 60000);
}

const melanger = (t) => { const c = [...t]; for (let i = c.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [c[i], c[j]] = [c[j], c[i]]; } return c; };

export async function lireConfig() {
  const { data } = await supabaseAdmin.from("mali_auto_config").select("*").eq("id", 1).maybeSingle();
  return data || { actif: false, publications_par_jour: 5, heure_debut: 8, heure_fin: 20, photos_par_publication: 3, legende_auto: true, modifie_par: null };
}

async function publierUne(cfg, jour) {
  if (!cfg.modifie_par) return { statut: "erreur", message: "Enregistrez une fois les réglages (bouton Enregistrer) avant de lancer l'automatique." };
  const N = cfg.photos_par_publication;
  const { data: actives, error } = await supabaseAdmin.from("boutiques").select("id, nom").eq("statut", "actif").limit(5000);
  if (error) return { statut: "erreur", message: error.message };
  const depuis = jourLocal(Date.now() - 14 * 86400e3);
  const { data: recents } = await supabaseAdmin.from("mali_auto_journal").select("boutique_id, jour").gte("jour", depuis);
  const aujourdhui = new Set((recents || []).filter((r) => r.jour === jour).map((r) => r.boutique_id));
  const recent = new Set((recents || []).map((r) => r.boutique_id));
  const libres = (actives || []).filter((b) => !aujourdhui.has(b.id));
  // d'abord les boutiques pas mises en avant depuis 14 jours, puis les autres
  const ordre = [...melanger(libres.filter((b) => !recent.has(b.id))), ...melanger(libres.filter((b) => recent.has(b.id)))];

  for (const b of ordre.slice(0, 40)) {
    const { count } = await supabaseAdmin.from("nouveautes").select("id", { count: "exact", head: true }).eq("boutique_id", b.id).gt("expire_le", new Date().toISOString());
    if ((count || 0) >= MAX_ACTIVES) continue;
    const { data: prods } = await supabaseAdmin.from("produits").select("nom, photo_url").eq("boutique_id", b.id).not("photo_url", "is", null).or("stock.is.null,stock.gt.0").limit(300);
    const vus = new Set();
    const uniques = (prods || []).filter((p) => p.photo_url && !vus.has(p.photo_url) && vus.add(p.photo_url));
    if (uniques.length < N) continue; // pas assez d'articles avec photo : on essaie une autre boutique
    const choisis = melanger(uniques).slice(0, N);
    const photos = choisis.map((p) => p.photo_url);
    const texte = cfg.legende_auto ? choisis.map((p) => p.nom).filter(Boolean).join(" · ").slice(0, 200) : null;
    const { data: n, error: e } = await supabaseAdmin.from("nouveautes").insert({
      boutique_id: b.id, auteur_id: cfg.modifie_par, photo_url: photos[0], photos, texte: texte || null,
      expire_le: new Date(Date.now() + DUREE_H * 3600e3).toISOString(), auto: true,
    }).select("id").single();
    if (e) return { statut: "erreur", message: e.message };
    await supabaseAdmin.from("mali_auto_journal").insert({ jour, boutique_id: b.id, nouveaute_id: n.id });
    console.log(`[MALI-AUTO] publié : ${b.nom} (${N} photos)`);
    return { statut: "publie", boutique: b.nom };
  }
  return { statut: "erreur", message: "Aucune boutique active avec assez d'articles photographiés n'est disponible aujourd'hui." };
}

let enCours = false;
// Appelé chaque minute (et par /api/mali-auto/tick). force = publication immédiate de test.
export async function tick({ force = false } = {}) {
  if (enCours) return { statut: "occupe" };
  enCours = true;
  try {
    const cfg = await lireConfig();
    if (!cfg.actif && !force) return { statut: "inactif" };
    const jour = jourLocal();
    if (!force) {
      const { data: faites } = await supabaseAdmin.from("mali_auto_journal").select("created_at").eq("jour", jour).order("created_at");
      const nb = (faites || []).length;
      if (nb >= cfg.publications_par_jour) return { statut: "termine" };
      const slots = creneaux(jour, cfg.publications_par_jour, cfg.heure_debut, cfg.heure_fin);
      if (slots.filter((t) => t <= Date.now()).length <= nb) return { statut: "attente", prochain: slots[nb] };
      const dernier = faites?.[nb - 1];
      if (dernier && Date.now() - new Date(dernier.created_at).getTime() < ECART_MIN_MS) return { statut: "attente" };
    }
    return await publierUne(cfg, jour);
  } catch (e) {
    console.error("[MALI-AUTO]", e);
    return { statut: "erreur", message: e.message };
  } finally { enCours = false; }
}

export function demarrerMaliAuto() {
  setTimeout(() => tick().catch(() => {}), 30000);
  setInterval(() => tick().catch(() => {}), 60000);
}
