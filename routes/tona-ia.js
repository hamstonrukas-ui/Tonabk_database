import express from "express";
import { verifyAuth, supabaseAdmin } from "../middleware/verifyAuth.js";
import { estAdminSecondaire } from "../middleware/roles.js";
import { ErreurIA, MODELE_PAR_DEFAUT } from "../lib/analysePhoto.js";
import { chercher, repondre } from "../lib/tonaIA.js";
import { chargerArticles, chercherArticles, quartiersConnus } from "../lib/catalogue.js";

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TYPES = ["prix", "activite", "procedure", "conseil", "tonabk", "lieu"];
const estAdmin = (req) => req.user.app_metadata?.role === "admin" || req.user.user_metadata?.role === "admin";
const equipe = (req) => estAdmin(req) || estAdminSecondaire(req);
const coupe = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

// Cache des infos actives (60 s)
let cache = { t: 0, infos: [] };
async function infosActives() {
  if (Date.now() - cache.t < 60000) return cache.infos;
  const { data, error } = await supabaseAdmin.from("tona_infos").select("id, type, titre, categorie, contenu, source, date_releve").eq("actif", true).limit(3000);
  if (error) { console.error("[TONA-IA] lecture infos", error.message); return cache.infos; }
  cache = { t: Date.now(), infos: data || [] };
  return cache.infos;
}

// Limite par jour : visiteur (IP) 15, connecté 40
const compteurs = new Map();
function consommer(cle, max) {
  const jour = new Date().toISOString().slice(0, 10), k = `${cle}|${jour}`;
  const n = (compteurs.get(k) || 0) + 1;
  if (n > max) return false;
  compteurs.set(k, n);
  if (compteurs.size > 2000) for (const x of compteurs.keys()) if (!x.endsWith(jour)) compteurs.delete(x);
  return true;
}

async function utilisateurOptionnel(req) {
  const t = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!t) return null;
  const { data } = await supabaseAdmin.auth.getUser(t);
  return data?.user || null;
}

// POST /api/tona-ia/question   { question, historique:[{role,texte}] }
router.post("/question", async (req, res) => {
  const question = coupe(req.body?.question, 600);
  if (question.length < 3) return res.status(400).json({ error: "Posez votre question" });
  try {
    const user = await utilisateurOptionnel(req);
    const ip = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
    if (!consommer(user ? user.id : `ip:${ip}`, user ? 40 : 15)) {
      return res.status(429).json({ error: user ? "Limite de questions atteinte pour aujourd'hui. Revenez demain." : "Limite atteinte. Connectez-vous pour poser plus de questions." });
    }
    const toutes = await infosActives();
    const faits = toutes.filter((i) => i.type === "tonabk").slice(0, 60); // toujours transmis à l'IA
    const infos = toutes.filter((i) => i.type !== "tonabk");
    const historique = Array.isArray(req.body?.historique) ? req.body.historique.slice(-6) : [];
    // On cherche avec la question + la dernière question précédente (suites de conversation)
    const dernier = [...historique].reverse().find((m) => m.role === "user");
    const trouvees = chercher(infos, question).concat(chercher(infos, dernier?.texte || "", 4));
    const uniques = [...new Map(trouvees.map((i) => [i.id, i])).values()].slice(0, 16);

    const [articles, geo] = await Promise.all([chargerArticles().catch(() => []), quartiersConnus().catch(() => "")]);
    const catalogue = articles.length ? chercherArticles(articles, question) : null;

    const out = await repondre({ question, historique, infos: uniques, faits, catalogue, geo, cle: process.env.ANTHROPIC_API_KEY, modele: process.env.TONA_IA_MODELE || process.env.ANALYSE_MODELE || MODELE_PAR_DEFAUT });

    const sansReponse = !!out.manque; // l'IA signale elle-même ce qui manque
    // Toutes les questions sont conservées (avec la réponse) pour que l'équipe voie ce que les gens demandent
    supabaseAdmin.from("tona_questions").insert({ question, reponse: out.reponse.slice(0, 3000), sujet_manquant: out.manque || null, repondue: !sansReponse, user_id: user?.id || null }).then(({ error }) => error && console.error("[TONA-IA] log question", error.message));
    res.json({ reponse: out.reponse, sources: out.sources, articles: out.articles, transmise: sansReponse });
  } catch (e) {
    if (e instanceof ErreurIA) return res.status(e.status || 502).json({ error: e.message });
    console.error("[TONA-IA]", e);
    res.status(500).json({ error: "Erreur du serveur" });
  }
});

// ---------- Équipe (admin + employés) ----------
router.get("/infos", verifyAuth, async (req, res) => {
  if (!equipe(req)) return res.status(403).json({ error: "Accès refusé" });
  const { data, error } = await supabaseAdmin.from("tona_infos").select("*").order("created_at", { ascending: false }).limit(1000);
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

function lireInfo(b) {
  const type = TYPES.includes(b?.type) ? b.type : "prix";
  const titre = coupe(b?.titre, 120), contenu = coupe(b?.contenu, 2000);
  if (!titre || !contenu) return { erreur: "Le titre et le contenu sont obligatoires" };
  const date = /^\d{4}-\d{2}-\d{2}$/.test(b?.date_releve || "") ? b.date_releve : new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10);
  return { v: { type, titre, categorie: coupe(b?.categorie, 60) || null, contenu, source: coupe(b?.source, 120) || null, date_releve: date, actif: b?.actif !== false, updated_at: new Date().toISOString() } };
}

router.post("/infos", verifyAuth, async (req, res) => {
  if (!equipe(req)) return res.status(403).json({ error: "Accès refusé" });
  const r = lireInfo(req.body);
  if (r.erreur) return res.status(400).json({ error: r.erreur });
  const { data, error } = await supabaseAdmin.from("tona_infos").insert({ ...r.v, auteur_id: req.user.id }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  cache.t = 0;
  res.status(201).json(data);
});

router.put("/infos/:id", verifyAuth, async (req, res) => {
  if (!equipe(req)) return res.status(403).json({ error: "Accès refusé" });
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide" });
  const r = lireInfo(req.body);
  if (r.erreur) return res.status(400).json({ error: r.erreur });
  const { data, error } = await supabaseAdmin.from("tona_infos").update(r.v).eq("id", req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  cache.t = 0;
  res.json(data);
});

router.delete("/infos/:id", verifyAuth, async (req, res) => {
  if (!equipe(req)) return res.status(403).json({ error: "Accès refusé" });
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide" });
  const { error } = await supabaseAdmin.from("tona_infos").delete().eq("id", req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  cache.t = 0;
  res.json({ ok: true });
});

router.get("/questions", verifyAuth, async (req, res) => {
  if (!equipe(req)) return res.status(403).json({ error: "Accès refusé" });
  const { data, error } = await supabaseAdmin.from("tona_questions").select("*").order("created_at", { ascending: false }).limit(500);
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

router.patch("/questions/:id", verifyAuth, async (req, res) => {
  if (!equipe(req)) return res.status(403).json({ error: "Accès refusé" });
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide" });
  const { error } = await supabaseAdmin.from("tona_questions").update({ traitee: true }).eq("id", req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

export default router;
