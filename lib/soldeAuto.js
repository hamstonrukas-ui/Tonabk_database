// Soldes automatiques : chaque jour, au moins 10 soldes à des heures différentes.
// Chaque solde : une boutique active au hasard, un article au hasard avec sa photo, -30 % sur le prix normal,
// quantité toujours inférieure à 20, fin de la promotion toujours 3 jours plus tard.
import { supabaseAdmin } from "../middleware/verifyAuth.js";
import { creneaux, jourLocal } from "./maliAuto.js";

const DUREE_H = 72;               // 3 jours, toujours
const QTE_MIN = 5, QTE_MAX = 19;  // toujours moins de 20
const ECART_MIN_MS = 10 * 60000;  // pas deux soldes automatiques à moins de 10 min
const SANS_REPETITION_J = 14;     // un même article n'est pas remis en solde avant 14 jours

const melanger = (t) => { const c = [...t]; for (let i = c.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [c[i], c[j]] = [c[j], c[i]]; } return c; };
const entierAlea = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

export const CONFIG_DEFAUT = { actif: false, soldes_par_jour: 10, heure_debut: 8, heure_fin: 20, reduction_pct: 30, modifie_par: null };

export async function lireConfigSoldes() {
  const { data } = await supabaseAdmin.from("soldes_auto_config").select("*").eq("id", 1).maybeSingle();
  return data || CONFIG_DEFAUT;
}

// Prix soldé = prix normal - réduction (30 % par défaut). Francs : entier ; dollars : 2 décimales.
export function prixSolde(prix, devise, pct) {
  const brut = Number(prix) * (1 - pct / 100);
  return String(devise || "USD").toUpperCase() === "CDF" || String(devise).toUpperCase() === "FC" ? Math.round(brut) : Math.round(brut * 100) / 100;
}

async function publierUn(cfg, jour) {
  if (!cfg.modifie_par) return { statut: "erreur", message: "Enregistrez une fois les réglages (bouton Enregistrer) avant de lancer l'automatique." };
  const { data: actives, error } = await supabaseAdmin.from("boutiques").select("id, nom").eq("statut", "actif").limit(5000);
  if (error) return { statut: "erreur", message: error.message };
  const depuis = jourLocal(Date.now() - SANS_REPETITION_J * 86400e3);
  const { data: recents } = await supabaseAdmin.from("soldes_auto_journal").select("boutique_id, produit_id, jour").gte("jour", depuis);
  const produitsRecents = new Set((recents || []).map((r) => r.produit_id));
  const boutiquesAujourdhui = new Set((recents || []).filter((r) => r.jour === jour).map((r) => r.boutique_id));
  // d'abord les boutiques pas encore tirées aujourd'hui, puis les autres
  const ordre = [...melanger((actives || []).filter((b) => !boutiquesAujourdhui.has(b.id))), ...melanger((actives || []).filter((b) => boutiquesAujourdhui.has(b.id)))];

  for (const b of ordre.slice(0, 40)) {
    const { data: prods } = await supabaseAdmin.from("produits").select("id, nom, description, prix, devise, stock, photo_url")
      .eq("boutique_id", b.id).not("photo_url", "is", null).gt("prix", 0).or("stock.is.null,stock.gt.0").limit(300);
    const dispo = (prods || []).filter((p) => p.photo_url && p.nom && !produitsRecents.has(p.id));
    if (!dispo.length) continue;
    const p = melanger(dispo)[0];
    let quantite = entierAlea(QTE_MIN, QTE_MAX);
    if (p.stock > 0) quantite = Math.max(1, Math.min(quantite, p.stock)); // jamais plus que le stock réel
    const { data: s, error: e } = await supabaseAdmin.from("soldes").insert({
      titre: p.nom, description: p.description || null,
      prix_normal: Number(p.prix), prix_solde: prixSolde(p.prix, p.devise, cfg.reduction_pct), devise: p.devise || "USD",
      quantite, photo_url: p.photo_url, photos: [p.photo_url],
      expire_le: new Date(Date.now() + DUREE_H * 3600e3).toISOString(), cree_par: cfg.modifie_par, auto: true,
    }).select("id").single();
    if (e) return { statut: "erreur", message: e.message };
    await supabaseAdmin.from("soldes_auto_journal").insert({ jour, boutique_id: b.id, produit_id: p.id, solde_id: s.id });
    console.log(`[SOLDES-AUTO] solde : ${p.nom} (${b.nom}) -${cfg.reduction_pct}% x${quantite}`);
    return { statut: "publie", boutique: b.nom, titre: p.nom };
  }
  return { statut: "erreur", message: "Aucun article avec photo et prix n'est disponible pour un solde (tous récents ou sans photo)." };
}

let enCours = false;
export async function tickSoldes({ force = false } = {}) {
  if (enCours) return { statut: "occupe" };
  enCours = true;
  try {
    const cfg = await lireConfigSoldes();
    if (!cfg.actif && !force) return { statut: "inactif" };
    const jour = jourLocal();
    if (!force) {
      const { data: faits } = await supabaseAdmin.from("soldes_auto_journal").select("created_at").eq("jour", jour).order("created_at");
      const nb = (faits || []).length;
      if (nb >= cfg.soldes_par_jour) return { statut: "termine" };
      const slots = creneaux(jour, cfg.soldes_par_jour, cfg.heure_debut, cfg.heure_fin);
      if (slots.filter((t) => t <= Date.now()).length <= nb) return { statut: "attente", prochain: slots[nb] };
      const dernier = faits?.[nb - 1];
      if (dernier && Date.now() - new Date(dernier.created_at).getTime() < ECART_MIN_MS) return { statut: "attente" };
    }
    return await publierUn(cfg, jour);
  } catch (e) {
    console.error("[SOLDES-AUTO]", e);
    return { statut: "erreur", message: e.message };
  } finally { enCours = false; }
}

export function demarrerSoldesAuto() {
  setTimeout(() => tickSoldes().catch(() => {}), 45000);
  setInterval(() => tickSoldes().catch(() => {}), 60000);
}
