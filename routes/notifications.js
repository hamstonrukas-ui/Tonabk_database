import express from "express";
import webpush from "web-push";
import { verifyAuth, supabaseAdmin } from "../middleware/verifyAuth.js";

const router = express.Router();

const CLE_PUBLIQUE = process.env.VAPID_PUBLIC_KEY;
const CLE_PRIVEE = process.env.VAPID_PRIVATE_KEY;
let pushPret = Boolean(CLE_PUBLIQUE && CLE_PRIVEE);
if (pushPret) {
  // VAPID_SUBJECT doit être « mailto:adresse@mail.com » ou une adresse https:// ; on complète si « mailto: » est oublié
  let sujet = String(process.env.VAPID_SUBJECT || "mailto:contact@tonabk.com").trim();
  if (!/^(mailto:|https:\/\/)/i.test(sujet)) sujet = `mailto:${sujet}`;
  try {
    webpush.setVapidDetails(sujet, CLE_PUBLIQUE, CLE_PRIVEE);
  } catch (e) {
    pushPret = false;
    console.error("[NOTIFICATIONS] configuration VAPID invalide :", e.message);
  }
} else {
  console.error("[NOTIFICATIONS] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY manquantes : les notifications sont désactivées");
}

function estAdmin(req) {
  return req.user.app_metadata?.role === "admin" || req.user.user_metadata?.role === "admin";
}
const court = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

// ───────── Public ─────────
router.get("/cle", (req, res) => {
  if (!pushPret) return res.status(503).json({ error: "Notifications non configurées" });
  res.json({ cle: CLE_PUBLIQUE });
});

// Anti-abus : 20 inscriptions / 10 min par adresse IP
const parIp = new Map();
function limite(req) {
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.ip;
  const now = Date.now();
  if (parIp.size > 5000) parIp.clear();
  const r = (parIp.get(ip) || []).filter((t) => now - t < 10 * 60000);
  r.push(now); parIp.set(ip, r);
  return r.length > 20;
}

router.post("/abonner", async (req, res) => {
  if (limite(req)) return res.status(429).json({ error: "Trop de demandes" });
  const { subscription, testeur } = req.body || {};
  const endpoint = subscription?.endpoint, p256dh = subscription?.keys?.p256dh, auth = subscription?.keys?.auth;
  if (typeof endpoint !== "string" || !endpoint.startsWith("https://") || endpoint.length > 1000 ||
      typeof p256dh !== "string" || typeof auth !== "string" || p256dh.length > 200 || auth.length > 100) {
    return res.status(400).json({ error: "Abonnement invalide" });
  }
  const { error } = await supabaseAdmin.from("push_abonnements").upsert(
    { endpoint, p256dh, auth, testeur: testeur === true, appareil: court(req.headers["user-agent"], 120), maj_le: new Date().toISOString() },
    { onConflict: "endpoint" }
  );
  if (error) { console.error("[NOTIFICATIONS] abonnement impossible", error.message); return res.status(500).json({ error: error.message }); }
  res.json({ ok: true });
});

router.post("/desabonner", async (req, res) => {
  const endpoint = req.body?.endpoint;
  if (typeof endpoint === "string") await supabaseAdmin.from("push_abonnements").delete().eq("endpoint", endpoint);
  res.json({ ok: true });
});

// ───────── Admin ─────────
router.get("/stats", verifyAuth, async (req, res) => {
  if (!estAdmin(req)) return res.status(403).json({ error: "Réservé à l'admin" });
  const [tous, testeurs, histo] = await Promise.all([
    supabaseAdmin.from("push_abonnements").select("id", { count: "exact", head: true }),
    supabaseAdmin.from("push_abonnements").select("id", { count: "exact", head: true }).eq("testeur", true),
    supabaseAdmin.from("push_envois").select("*").order("created_at", { ascending: false }).limit(20),
  ]);
  res.json({ configure: pushPret, abonnes: tous.count || 0, testeurs: testeurs.count || 0, envois: histo.data || [] });
});

let envoiEnCours = false;
router.post("/envoyer", verifyAuth, async (req, res) => {
  if (!estAdmin(req)) return res.status(403).json({ error: "Réservé à l'admin" });
  if (!pushPret) return res.status(503).json({ error: "Clés VAPID manquantes sur le serveur" });
  const titre = court(req.body?.titre, 60), message = court(req.body?.message, 180);
  let url = court(req.body?.url, 300) || "/";
  const test = req.body?.test === true;
  if (!titre || !message) return res.status(400).json({ error: "Titre et message requis" });
  if (!url.startsWith("/") && !url.startsWith("https://")) return res.status(400).json({ error: "Le lien doit commencer par / ou https://" });
  if (envoiEnCours) return res.status(429).json({ error: "Un envoi est déjà en cours" });

  envoiEnCours = true;
  try {
    const charge = JSON.stringify({ titre, message, url });
    let envoyes = 0, echecs = 0; const aSupprimer = [];
    for (let debut = 0; ; debut += 1000) {
      let q = supabaseAdmin.from("push_abonnements").select("endpoint,p256dh,auth").order("created_at").range(debut, debut + 999);
      if (test) q = q.eq("testeur", true);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      if (!data?.length) break;
      for (let i = 0; i < data.length; i += 25) {
        const lot = data.slice(i, i + 25);
        const res2 = await Promise.allSettled(lot.map((a) =>
          webpush.sendNotification({ endpoint: a.endpoint, keys: { p256dh: a.p256dh, auth: a.auth } }, charge, { TTL: 86400, urgency: "normal" })
        ));
        res2.forEach((r, k) => {
          if (r.status === "fulfilled") envoyes++;
          else { echecs++; if ([404, 410].includes(r.reason?.statusCode)) aSupprimer.push(lot[k].endpoint); }
        });
      }
      if (data.length < 1000) break;
    }
    for (let i = 0; i < aSupprimer.length; i += 100) {
      await supabaseAdmin.from("push_abonnements").delete().in("endpoint", aSupprimer.slice(i, i + 100));
    }
    if (!test) {
      await supabaseAdmin.from("push_envois").insert({ titre, message, url, cible: "tous", envoyes, echecs, supprimes: aSupprimer.length });
    }
    res.json({ envoyes, echecs, supprimes: aSupprimer.length, test });
  } catch (e) {
    console.error("[NOTIFICATIONS] envoi", e.message);
    res.status(500).json({ error: e.message });
  } finally {
    envoiEnCours = false;
  }
});

export default router;
