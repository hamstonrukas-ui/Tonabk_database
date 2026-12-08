// Kisakoshi automatique : le système compose des valises (lots d'articles réels des boutiques) selon des recettes
// par genre (ex. Femme = sac à main + pantalon + body), applique la réduction réglée par l'admin et les publie au nom de TonaBk.
import { supabaseAdmin } from "../middleware/verifyAuth.js";
import { creneaux, jourLocal } from "./maliAuto.js";

const ECART_MIN_MS = 10 * 60000;   // pas deux valises automatiques à moins de 10 min
const SANS_REPETITION_J = 14;      // un même article n'est pas remis dans une valise avant 14 jours
const MAX_PHOTOS = 10;

export const CONFIG_DEFAUT = { actif: false, valises_par_jour: 4, heure_debut: 8, heure_fin: 20, reduction_pct: 10, duree_jours: 3, max_actives: 12, meme_boutique: false, modifie_par: null };

const melanger = (t) => { const c = [...t]; for (let i = c.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [c[i], c[j]] = [c[j], c[i]]; } return c; };
const estFrancs = (d) => ["CDF", "FC"].includes(String(d || "").toUpperCase());
const fmt = (n, d) => `${Number(n).toLocaleString("fr-FR")} ${d || "USD"}`;

export async function lireConfigKisa() {
  const { data } = await supabaseAdmin.from("kisa_auto_config").select("*").eq("id", 1).maybeSingle();
  return data || CONFIG_DEFAUT;
}

// Prix du lot : dollars arrondis à 0,5 ; francs arrondis à 500
export function prixLot(total, devise, pct) {
  const brut = Number(total) * (1 - pct / 100);
  const arrondi = estFrancs(devise) ? Math.max(500, Math.round(brut / 500) * 500) : Math.max(1, Math.round(brut * 2) / 2);
  return Math.min(arrondi, Number(total));
}

export async function lireArbre() {
  const { data } = await supabaseAdmin.from("sous_categories").select("id, parent_id, nom, categorie_id").eq("actif", true).limit(2000);
  return data || [];
}

// Une rubrique cochée inclut aussi toutes ses sous-rubriques
export function etendre(ids, arbre) {
  const enfants = new Map();
  for (const n of arbre) { if (!enfants.has(n.parent_id)) enfants.set(n.parent_id, []); enfants.get(n.parent_id).push(n.id); }
  const res = new Set(); const pile = [...(ids || [])];
  while (pile.length) { const id = pile.pop(); if (res.has(id)) continue; res.add(id); pile.push(...(enfants.get(id) || [])); }
  return [...res];
}

// Tire les articles d'une valise : `qte` articles distincts par créneau
function tirer(pools, creneauxRecette) {
  const pris = new Set(); const choix = [];
  for (let i = 0; i < creneauxRecette.length; i++) {
    const dispo = melanger(pools[i].filter((p) => !pris.has(p.id)));
    const qte = creneauxRecette[i].qte || 1;
    if (dispo.length < qte) return null;
    for (const p of dispo.slice(0, qte)) { pris.add(p.id); choix.push({ ...p, creneau: i }); }
  }
  return choix;
}

async function composer(recette, cfg, recents) {
  const arbre = await lireArbre();
  const slots = recette.creneaux || [];
  if (!slots.length) return { erreur: `La recette « ${recette.nom} » n'a aucun créneau` };
  const pools = [];
  for (const s of slots) {
    const ids = etendre(s.sous_categorie_ids, arbre);
    if (!ids.length) return { erreur: `Le créneau « ${s.label} » n'a aucune rubrique choisie` };
    const { data, error } = await supabaseAdmin.from("produits")
      .select("id, nom, prix, devise, stock, photo_url, boutique_id, boutiques!inner(nom, statut)")
      .in("sous_categorie_id", ids).eq("boutiques.statut", "actif")
      .not("photo_url", "is", null).gt("prix", 0).or("stock.is.null,stock.gt.0").limit(600);
    if (error) return { erreur: error.message };
    pools.push((data || []).filter((p) => p.photo_url && p.nom && !recents.has(p.id)));
  }
  const devises = melanger([...new Set(pools.flat().map((p) => p.devise || "USD"))]);
  for (const dev of devises) {
    const pd = pools.map((p) => p.filter((x) => (x.devise || "USD") === dev));
    let choix = null;
    if (cfg.meme_boutique) {
      for (const bid of melanger([...new Set(pd[0].map((p) => p.boutique_id))])) {
        choix = tirer(pd.map((p) => p.filter((x) => x.boutique_id === bid)), slots);
        if (choix) break;
      }
    } else choix = tirer(pd, slots);
    if (!choix) continue;

    const total = choix.reduce((t, p) => t + Number(p.prix), 0);
    const prix = prixLot(total, dev, cfg.reduction_pct);
    const pct = total > 0 ? Math.round((1 - prix / total) * 100) : 0;
    const contenu = `Valise ${recette.genre} : ` + slots.map((s) => `${(s.qte || 1) > 1 ? s.qte + " " : ""}${s.label}`).join(" + ");
    return {
      contenu, prix, devise: dev, total,
      message: pct > 0 ? `Valeur normale ${fmt(total, dev)} · prix du lot ${fmt(prix, dev)} (-${pct} %)` : null,
      photos: [...new Set(choix.map((p) => p.photo_url))].slice(0, MAX_PHOTOS),
      sources: choix.map((p) => ({ produit_id: p.id, nom: p.nom, prix: Number(p.prix), boutique_id: p.boutique_id, boutique: p.boutiques?.nom || null })),
      produits: choix.map((p) => p.id),
    };
  }
  return { erreur: `Pas assez d'articles disponibles pour la recette « ${recette.nom} » (photo, prix, stock, même devise, pas utilisés ces ${SANS_REPETITION_J} derniers jours)` };
}

async function publierUne(cfg, jour, { recetteId } = {}) {
  if (!cfg.modifie_par) return { statut: "erreur", message: "Enregistrez une fois les réglages (bouton Enregistrer) avant de lancer l'automatique." };
  let { data: recettes } = await supabaseAdmin.from("kisa_auto_recettes").select("*").eq("actif", true);
  if (recetteId) recettes = (recettes || []).filter((r) => r.id === recetteId);
  if (!recettes?.length) return { statut: "erreur", message: recetteId ? "Recette introuvable ou désactivée" : "Aucune recette active : créez-en une (ex. Femme, Homme)." };

  const depuis = jourLocal(Date.now() - SANS_REPETITION_J * 86400e3);
  const { data: journal } = await supabaseAdmin.from("kisa_auto_journal").select("recette_id, produits, jour").gte("jour", depuis);
  const recents = new Set((journal || []).flatMap((j) => j.produits || []));
  const compteur = new Map();
  for (const j of journal || []) if (j.jour === jour) compteur.set(j.recette_id, (compteur.get(j.recette_id) || 0) + 1);
  // la recette la moins publiée aujourd'hui passe en premier (alternance Femme / Homme…)
  const ordre = melanger(recettes).sort((a, b) => (compteur.get(a.id) || 0) - (compteur.get(b.id) || 0));

  let derniereErreur = "";
  for (const r of ordre) {
    const v = await composer(r, cfg, recents);
    if (v.erreur) { derniereErreur = v.erreur; continue; }
    const { data: k, error } = await supabaseAdmin.from("kisakoshi").insert({
      boutique_id: null, auteur_id: cfg.modifie_par, contenu: v.contenu, prix: v.prix, devise: v.devise,
      photos: v.photos, message: v.message, expire_le: new Date(Date.now() + cfg.duree_jours * 86400e3).toISOString(),
      auto: true, genre: r.genre, valeur_normale: v.total, sources: v.sources,
    }).select("id").single();
    if (error) return { statut: "erreur", message: error.message };
    await supabaseAdmin.from("kisa_auto_journal").insert({ jour, recette_id: r.id, kisakoshi_id: k.id, produits: v.produits });
    console.log(`[KISAKOSHI-AUTO] ${v.contenu} → ${fmt(v.prix, v.devise)}`);
    return { statut: "publie", contenu: v.contenu, prix: v.prix, devise: v.devise };
  }
  return { statut: "erreur", message: derniereErreur || "Aucune valise n'a pu être composée" };
}

let enCours = false;
export async function tickKisakoshi({ force = false, recetteId } = {}) {
  if (enCours) return { statut: "occupe" };
  enCours = true;
  try {
    const cfg = await lireConfigKisa();
    if (!cfg.actif && !force) return { statut: "inactif" };
    const jour = jourLocal();
    if (!force) {
      // ménage : les lignes des valises automatiques expirées depuis plus de 7 jours (les photos des articles ne sont jamais touchées)
      await supabaseAdmin.from("kisakoshi").delete().eq("auto", true).lt("expire_le", new Date(Date.now() - 7 * 86400e3).toISOString());
      const { count } = await supabaseAdmin.from("kisakoshi").select("id", { count: "exact", head: true }).eq("auto", true).gt("expire_le", new Date().toISOString());
      if ((count || 0) >= cfg.max_actives) return { statut: "plein" };
      const { data: faits } = await supabaseAdmin.from("kisa_auto_journal").select("created_at").eq("jour", jour).order("created_at");
      const nb = (faits || []).length;
      if (nb >= cfg.valises_par_jour) return { statut: "termine" };
      const slots = creneaux(jour, cfg.valises_par_jour, cfg.heure_debut, cfg.heure_fin);
      if (slots.filter((t) => t <= Date.now()).length <= nb) return { statut: "attente", prochain: slots[nb] };
      const dernier = faits?.[nb - 1];
      if (dernier && Date.now() - new Date(dernier.created_at).getTime() < ECART_MIN_MS) return { statut: "attente" };
    }
    return await publierUne(cfg, jour, { recetteId });
  } catch (e) {
    console.error("[KISAKOSHI-AUTO]", e);
    return { statut: "erreur", message: e.message };
  } finally { enCours = false; }
}

export function demarrerKisakoshiAuto() {
  setTimeout(() => tickKisakoshi().catch(() => {}), 55000);
  setInterval(() => tickKisakoshi().catch(() => {}), 60000);
}

// ---- Proposition automatique de recette (mots-clés cherchés dans l'arbre des rubriques) ----
const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const MODELES = {
  Femme: [["Sac à main", /sac/], ["Pantalon", /pantalon|jean|legging/], ["Body", /body/]],
  Homme: [["Pantalon", /pantalon|jean/], ["Chemise", /chemise|polo/], ["T-shirt", /t-?shirt|tee/]],
  Enfant: [["Ensemble", /ensemble/], ["Haut", /haut|t-?shirt/], ["Pantalon", /pantalon|short/]],
};
export function suggererRecette(genre, arbre) {
  const modele = MODELES[genre];
  if (!modele) return { creneaux: [] };
  const racine = arbre.find((n) => norm(n.nom) === norm(genre));
  const dansGenre = racine ? new Set(etendre([racine.id], arbre)) : null;
  const creneauxRes = [];
  for (const [label, re] of modele) {
    const trouves = arbre.filter((n) => re.test(norm(n.nom)));
    const prefs = dansGenre ? trouves.filter((n) => dansGenre.has(n.id)) : [];
    const choisis = prefs.length ? prefs : trouves;
    if (choisis.length) creneauxRes.push({ label, qte: 1, sous_categorie_ids: choisis.map((n) => n.id) });
  }
  return { creneaux: creneauxRes };
}
