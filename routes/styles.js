// Styles (Kisakoshi manuel) : catégories de styles, publications photo/vidéo des membres, j'aime, commentaires, modération.
import express from "express";
import multer from "multer";
import { randomUUID } from "crypto";
import { S3Client, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { verifyAuth, supabaseAdmin } from "../middleware/verifyAuth.js";

const router = express.Router();

const r2 = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY },
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MEDIAS = 5;
const MAX_POSTS_PAR_JOUR = 5;
const MAX_COMMENTAIRES_PAR_HEURE = 20;
const SIGNALEMENTS_POUR_MASQUER = 3;
const PAR_PAGE = 12;

const EXT = {
  "image/jpeg": ["jpg", "image"], "image/png": ["png", "image"], "image/webp": ["webp", "image"],
  "video/mp4": ["mp4", "video"], "video/webm": ["webm", "video"], "video/quicktime": ["mov", "video"],
};
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

// Équipe : admin complet + admin secondaire (reconnu uniquement via app_metadata). Les deux peuvent publier et modérer.
const estComplet = (u) => u?.app_metadata?.role === "admin" || u?.user_metadata?.role === "admin";
const estAdmin = (u) => estComplet(u) || u?.app_metadata?.role === "admin_secondaire";
const completSeulement = (req, res, next) => (estComplet(req.user) ? next() : res.status(403).json({ error: "Réservé à l'administrateur principal" }));
const prefixeMedias = () => `${process.env.R2_PUBLIC_URL}/styles/`;
const CHAMPS_POST = "id, user_id, categorie_id, description, medias, provenance, prix_info, officiel, statut, refus_motif, likes_count, comments_count, created_at";

async function utilisateurFacultatif(req) {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) return null;
  const { data } = await supabaseAdmin.auth.getUser(token);
  return data?.user || null;
}

async function validationActive() {
  const { data } = await supabaseAdmin.from("styles_reglages").select("validation").eq("id", 1).maybeSingle();
  return data ? !!data.validation : true;
}

// ---------- profils ----------
async function assurerProfil(user) {
  const { data: existant } = await supabaseAdmin.from("profils_communaute").select("*").eq("user_id", user.id).maybeSingle();
  if (existant) return existant;
  const base = estAdmin(user) ? "tonabk" : "membre";
  for (let i = 0; i < 8; i++) {
    const pseudo = i === 0 && estAdmin(user) ? base : `${base}${Math.floor(1000 + Math.random() * 9000)}`;
    const { data, error } = await supabaseAdmin.from("profils_communaute").insert({ user_id: user.id, pseudo }).select().single();
    if (!error) return data;
  }
  throw new Error("Impossible de créer le profil");
}

async function profilsPar(ids) {
  const map = new Map();
  if (!ids.length) return map;
  const { data } = await supabaseAdmin.from("profils_communaute").select("user_id, pseudo, avatar_url").in("user_id", ids);
  for (const p of data || []) map.set(p.user_id, p);
  return map;
}

async function idsBloques(userId) {
  if (!userId) return [];
  const [{ data: a }, { data: b }] = await Promise.all([
    supabaseAdmin.from("communaute_blocages").select("bloque_id").eq("user_id", userId),
    supabaseAdmin.from("communaute_blocages").select("user_id").eq("bloque_id", userId),
  ]);
  return [...new Set([...(a || []).map((x) => x.bloque_id), ...(b || []).map((x) => x.user_id)])];
}

async function enrichir(posts, moi) {
  if (!posts.length) return [];
  const ids = posts.map((p) => p.id);
  const profils = await profilsPar([...new Set(posts.map((p) => p.user_id))]);
  const jaime = new Set();
  if (moi) {
    const { data } = await supabaseAdmin.from("styles_likes").select("style_id").eq("user_id", moi.id).in("style_id", ids);
    for (const l of data || []) jaime.add(l.style_id);
  }
  const catIds = [...new Set(posts.map((p) => p.categorie_id).filter(Boolean))];
  const cats = new Map();
  if (catIds.length) {
    const { data } = await supabaseAdmin.from("styles_categories").select("id, slug, nom, emoji").in("id", catIds);
    for (const c of data || []) cats.set(c.id, c);
  }
  const { data: liens } = await supabaseAdmin.from("styles_produits").select("style_id, produit_id").in("style_id", ids);
  const produitsMap = new Map();
  const pids = [...new Set((liens || []).map((l) => l.produit_id))];
  if (pids.length) {
    const { data: prods } = await supabaseAdmin.from("produits").select("id, nom, prix, devise, photo_url, photo_thumb_url, boutiques(nom)").in("id", pids);
    for (const p of prods || []) produitsMap.set(p.id, { id: p.id, nom: p.nom, prix: p.prix, devise: p.devise, photo: p.photo_thumb_url || p.photo_url, boutique: p.boutiques?.nom || null });
  }
  return posts.map((p) => ({
    ...p,
    auteur: p.officiel ? { user_id: p.user_id, pseudo: "TonaBk", avatar_url: null, officiel: true } : profils.get(p.user_id) || { user_id: p.user_id, pseudo: "membre", avatar_url: null },
    categorie: cats.get(p.categorie_id) || null,
    aime: jaime.has(p.id),
    est_moi: moi?.id === p.user_id,
    produits: (liens || []).filter((l) => l.style_id === p.id).map((l) => produitsMap.get(l.produit_id)).filter(Boolean),
  }));
}

// ================= CATÉGORIES =================
router.get("/categories", async (_req, res) => {
  const { data: cats, error } = await supabaseAdmin.from("styles_categories").select("id, slug, nom, emoji, description, ordre").eq("actif", true).order("ordre").order("created_at");
  if (error) return res.status(500).json({ error: error.message });
  const { data: posts } = await supabaseAdmin.from("styles_posts").select("categorie_id, medias").eq("statut", "actif").order("created_at", { ascending: false }).limit(2000);
  const compte = new Map(); const photo = new Map();
  for (const p of posts || []) {
    compte.set(p.categorie_id, (compte.get(p.categorie_id) || 0) + 1);
    const im = (p.medias || []).find((m) => m.type === "image");
    if (im && !photo.has(p.categorie_id)) photo.set(p.categorie_id, im.url);
  }
  res.json((cats || []).map((c) => ({ ...c, nb: compte.get(c.id) || 0, photo: photo.get(c.id) || null })));
});

// ================= FIL =================
router.get("/posts", async (req, res) => {
  try {
    const moi = await utilisateurFacultatif(req);
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const debut = (page - 1) * PAR_PAGE;
    const bloques = await idsBloques(moi?.id);
    let q = supabaseAdmin.from("styles_posts").select(CHAMPS_POST).eq("statut", "actif");
    if (req.query.categorie) {
      const { data: c } = await supabaseAdmin.from("styles_categories").select("id").eq("slug", String(req.query.categorie)).maybeSingle();
      if (!c) return res.json({ data: [], aPlus: false });
      q = q.eq("categorie_id", c.id);
    }
    if (bloques.length) q = q.not("user_id", "in", `(${bloques.join(",")})`);
    if (req.query.tri === "populaire") q = q.order("likes_count", { ascending: false }).order("created_at", { ascending: false });
    else q = q.order("officiel", { ascending: false }).order("created_at", { ascending: false });
    const { data, error } = await q.range(debut, debut + PAR_PAGE);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ data: await enrichir(data.slice(0, PAR_PAGE), moi), aPlus: data.length > PAR_PAGE });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get("/posts/:id", async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(404).json({ error: "Publication introuvable" });
  const moi = await utilisateurFacultatif(req);
  const { data } = await supabaseAdmin.from("styles_posts").select(CHAMPS_POST).eq("id", req.params.id).maybeSingle();
  const proprietaire = moi && (moi.id === data?.user_id || estAdmin(moi));
  if (!data || (data.statut !== "actif" && !proprietaire)) return res.status(404).json({ error: "Publication introuvable" });
  if ((await idsBloques(moi?.id)).includes(data.user_id)) return res.status(404).json({ error: "Publication introuvable" });
  res.json((await enrichir([data], moi))[0]);
});

// ================= PUBLIER =================
router.post("/upload", verifyAuth, (req, res, next) => {
  upload.single("fichier")(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "Fichier trop lourd (25 Mo maximum)" : "Fichier invalide" });
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "Aucun fichier reçu" });
    const info = EXT[req.file.mimetype];
    if (!info) return res.status(400).json({ error: "Format non pris en charge (photo JPG/PNG/WebP ou vidéo MP4/WebM)" });
    const key = `styles/${req.user.id}/${randomUUID()}.${info[0]}`;
    await r2.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key, Body: req.file.buffer, ContentType: req.file.mimetype }));
    res.json({ url: `${process.env.R2_PUBLIC_URL}/${key}`, type: info[1] });
  } catch (e) {
    console.error("Upload styles :", e);
    res.status(500).json({ error: "Échec de l'envoi du fichier" });
  }
});

router.post("/posts", verifyAuth, async (req, res) => {
  try {
    const { description, provenance, prix_info, produit_ids, categorie_id } = req.body || {};
    const admin = estAdmin(req.user);
    const medias = (Array.isArray(req.body?.medias) ? req.body.medias : [])
      .filter((m) => m && typeof m.url === "string" && m.url.startsWith(prefixeMedias()) && ["image", "video"].includes(m.type))
      .slice(0, MAX_MEDIAS).map((m) => ({ type: m.type, url: m.url }));
    if (!medias.length) return res.status(400).json({ error: "Ajoutez au moins une photo ou une vidéo" });
    if (medias.filter((m) => m.type === "video").length > 1) return res.status(400).json({ error: "Une seule vidéo par publication" });
    if (!UUID.test(categorie_id || "")) return res.status(400).json({ error: "Choisissez un style (fac, église, cérémonie…)" });
    const { data: cat } = await supabaseAdmin.from("styles_categories").select("id").eq("id", categorie_id).eq("actif", true).maybeSingle();
    if (!cat) return res.status(400).json({ error: "Ce style n'existe pas" });

    if (!admin) {
      const depuis = new Date(Date.now() - 86400000).toISOString();
      const { count } = await supabaseAdmin.from("styles_posts").select("id", { count: "exact", head: true }).eq("user_id", req.user.id).gte("created_at", depuis);
      if ((count || 0) >= MAX_POSTS_PAR_JOUR) return res.status(429).json({ error: `Limite de ${MAX_POSTS_PAR_JOUR} publications par jour atteinte` });
    }
    await assurerProfil(req.user);
    const officiel = admin && req.body?.officiel === true;
    const statut = officiel || admin || !(await validationActive()) ? "actif" : "en_attente";

    const { data: post, error } = await supabaseAdmin.from("styles_posts").insert({
      user_id: req.user.id, categorie_id, medias, officiel, statut,
      description: String(description || "").trim().slice(0, 600) || null,
      provenance: String(provenance || "").trim().slice(0, 120) || null,
      prix_info: String(prix_info || "").trim().slice(0, 60) || null,
    }).select(CHAMPS_POST).single();
    if (error) return res.status(500).json({ error: error.message });

    const pids = [...new Set((Array.isArray(produit_ids) ? produit_ids : []).filter((x) => UUID.test(x)))].slice(0, 6);
    if (pids.length) {
      const { data: valides } = await supabaseAdmin.from("produits").select("id").in("id", pids);
      if (valides?.length) await supabaseAdmin.from("styles_produits").insert(valides.map((p) => ({ style_id: post.id, produit_id: p.id })));
    }
    res.status(201).json(post);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function cleR2(url) {
  const base = `${process.env.R2_PUBLIC_URL}/`;
  return typeof url === "string" && url.startsWith(base) ? url.slice(base.length) : null;
}

router.delete("/posts/:id", verifyAuth, async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(404).json({ error: "Introuvable" });
  const { data: post } = await supabaseAdmin.from("styles_posts").select("id, user_id, medias").eq("id", req.params.id).maybeSingle();
  if (!post) return res.status(404).json({ error: "Introuvable" });
  if (post.user_id !== req.user.id && !estAdmin(req.user)) return res.status(403).json({ error: "Interdit" });
  await supabaseAdmin.from("styles_posts").delete().eq("id", post.id);
  for (const m of post.medias || []) {
    const key = cleR2(m.url);
    if (key?.startsWith("styles/")) r2.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key })).catch(() => {});
  }
  res.json({ ok: true });
});

// ================= J'AIME =================
router.post("/posts/:id/like", verifyAuth, async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(404).json({ error: "Introuvable" });
  const id = req.params.id;
  const { data: post } = await supabaseAdmin.from("styles_posts").select("id").eq("id", id).eq("statut", "actif").maybeSingle();
  if (!post) return res.status(404).json({ error: "Publication introuvable" });
  const { data: deja } = await supabaseAdmin.from("styles_likes").select("style_id").eq("style_id", id).eq("user_id", req.user.id).maybeSingle();
  if (deja) await supabaseAdmin.from("styles_likes").delete().eq("style_id", id).eq("user_id", req.user.id);
  else await supabaseAdmin.from("styles_likes").insert({ style_id: id, user_id: req.user.id });
  const { count } = await supabaseAdmin.from("styles_likes").select("style_id", { count: "exact", head: true }).eq("style_id", id);
  await supabaseAdmin.from("styles_posts").update({ likes_count: count || 0 }).eq("id", id);
  res.json({ aime: !deja, likes: count || 0 });
});

// ================= COMMENTAIRES =================
router.get("/posts/:id/commentaires", async (req, res) => {
  if (!UUID.test(req.params.id)) return res.json([]);
  const moi = await utilisateurFacultatif(req);
  const bloques = await idsBloques(moi?.id);
  const { data } = await supabaseAdmin.from("styles_commentaires").select("id, user_id, texte, created_at").eq("style_id", req.params.id).order("created_at", { ascending: true }).limit(200);
  const liste = (data || []).filter((c) => !bloques.includes(c.user_id));
  const profils = await profilsPar([...new Set(liste.map((c) => c.user_id))]);
  res.json(liste.map((c) => ({ ...c, auteur: profils.get(c.user_id) || { pseudo: "membre", avatar_url: null }, est_moi: moi?.id === c.user_id })));
});

router.post("/posts/:id/commentaires", verifyAuth, async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(404).json({ error: "Introuvable" });
  const texte = String(req.body?.texte || "").trim().slice(0, 500);
  if (!texte) return res.status(400).json({ error: "Commentaire vide" });
  const { data: post } = await supabaseAdmin.from("styles_posts").select("id").eq("id", req.params.id).eq("statut", "actif").maybeSingle();
  if (!post) return res.status(404).json({ error: "Publication introuvable" });
  if (!estAdmin(req.user)) {
    const depuis = new Date(Date.now() - 3600000).toISOString();
    const { count } = await supabaseAdmin.from("styles_commentaires").select("id", { count: "exact", head: true }).eq("user_id", req.user.id).gte("created_at", depuis);
    if ((count || 0) >= MAX_COMMENTAIRES_PAR_HEURE) return res.status(429).json({ error: "Trop de commentaires, réessayez dans un moment" });
  }
  await assurerProfil(req.user);
  const { data, error } = await supabaseAdmin.from("styles_commentaires").insert({ style_id: req.params.id, user_id: req.user.id, texte }).select("id, user_id, texte, created_at").single();
  if (error) return res.status(500).json({ error: error.message });
  const { count } = await supabaseAdmin.from("styles_commentaires").select("id", { count: "exact", head: true }).eq("style_id", req.params.id);
  await supabaseAdmin.from("styles_posts").update({ comments_count: count || 0 }).eq("id", req.params.id);
  const profil = (await profilsPar([req.user.id])).get(req.user.id);
  res.status(201).json({ ...data, auteur: profil, est_moi: true, comments_count: count || 0 });
});

router.delete("/commentaires/:id", verifyAuth, async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(404).json({ error: "Introuvable" });
  const { data: c } = await supabaseAdmin.from("styles_commentaires").select("id, user_id, style_id").eq("id", req.params.id).maybeSingle();
  if (!c) return res.status(404).json({ error: "Introuvable" });
  const { data: post } = await supabaseAdmin.from("styles_posts").select("user_id").eq("id", c.style_id).maybeSingle();
  if (c.user_id !== req.user.id && post?.user_id !== req.user.id && !estAdmin(req.user)) return res.status(403).json({ error: "Interdit" });
  await supabaseAdmin.from("styles_commentaires").delete().eq("id", c.id);
  const { count } = await supabaseAdmin.from("styles_commentaires").select("id", { count: "exact", head: true }).eq("style_id", c.style_id);
  await supabaseAdmin.from("styles_posts").update({ comments_count: count || 0 }).eq("id", c.style_id);
  res.json({ ok: true, comments_count: count || 0 });
});

// ================= MON ESPACE =================
router.get("/moi", verifyAuth, async (req, res) => {
  try {
    const profil = await assurerProfil(req.user);
    const automatique = req.user.is_anonymous === true || req.user.app_metadata?.provider === "anonymous";
    res.json({ ...profil, compte_automatique: automatique, email: req.user.email || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put("/moi", verifyAuth, async (req, res) => {
  try {
    await assurerProfil(req.user);
    const pseudo = String(req.body?.pseudo || "").trim().toLowerCase();
    if (!/^[a-z0-9_.]{3,24}$/.test(pseudo)) return res.status(400).json({ error: "Pseudo : 3 à 24 caractères (lettres, chiffres, _ et .)" });
    if (pseudo === "tonabk" && !estAdmin(req.user)) return res.status(400).json({ error: "Ce pseudo est réservé" });
    const { data: pris } = await supabaseAdmin.from("profils_communaute").select("user_id").eq("pseudo", pseudo).neq("user_id", req.user.id).maybeSingle();
    if (pris) return res.status(409).json({ error: "Ce pseudo est déjà pris" });
    const { data, error } = await supabaseAdmin.from("profils_communaute").update({ pseudo }).eq("user_id", req.user.id).select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Mes publications avec leur statut (en attente / publié / refusé)
router.get("/moi/posts", verifyAuth, async (req, res) => {
  const { data, error } = await supabaseAdmin.from("styles_posts").select(CHAMPS_POST).eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(100);
  if (error) return res.status(500).json({ error: error.message });
  res.json(await enrichir(data, req.user));
});

// ================= SIGNALER / BLOQUER =================
router.post("/signaler", verifyAuth, async (req, res) => {
  const { style_id, commentaire_id } = req.body || {};
  const motif = String(req.body?.motif || "").trim().slice(0, 200);
  const sOk = UUID.test(style_id || ""), cOk = UUID.test(commentaire_id || "");
  if (!motif || (!sOk && !cOk)) return res.status(400).json({ error: "Signalement incomplet" });
  const { error } = await supabaseAdmin.from("communaute_signalements").insert({ user_id: req.user.id, motif, style_id: sOk ? style_id : null, commentaire_id: cOk ? commentaire_id : null });
  if (error && error.code !== "23505") return res.status(500).json({ error: error.message });
  if (sOk) {
    const { count } = await supabaseAdmin.from("communaute_signalements").select("id", { count: "exact", head: true }).eq("style_id", style_id).eq("traite", false);
    if ((count || 0) >= SIGNALEMENTS_POUR_MASQUER) await supabaseAdmin.from("styles_posts").update({ statut: "signale" }).eq("id", style_id).eq("statut", "actif").eq("officiel", false);
  }
  res.json({ ok: true });
});

router.post("/bloquer/:userId", verifyAuth, async (req, res) => {
  const cible = req.params.userId;
  if (!UUID.test(cible) || cible === req.user.id) return res.status(400).json({ error: "Action impossible" });
  await supabaseAdmin.from("communaute_blocages").upsert({ user_id: req.user.id, bloque_id: cible });
  res.json({ bloque: true });
});

// Articles TonaBk à identifier sur un style
router.get("/produits", async (req, res) => {
  const q = String(req.query.q || "").trim().replace(/[%,()]/g, " ").slice(0, 40);
  if (q.length < 2) return res.json([]);
  const { data } = await supabaseAdmin.from("produits").select("id, nom, prix, devise, photo_url, photo_thumb_url, boutiques(nom)").ilike("nom", `%${q}%`).limit(12);
  res.json((data || []).map((p) => ({ id: p.id, nom: p.nom, prix: p.prix, devise: p.devise, photo: p.photo_thumb_url || p.photo_url, boutique: p.boutiques?.nom || null })));
});

// ================= ADMIN =================
router.use("/admin", verifyAuth, (req, res, next) => (estAdmin(req.user) ? next() : res.status(403).json({ error: "Réservé à l'admin" })));

// File de validation : en attente d'abord, puis signalés / masqués
router.get("/admin/file", async (_req, res) => {
  const [{ data: attente }, { data: autres }, { data: signaux }, reglage] = await Promise.all([
    supabaseAdmin.from("styles_posts").select(CHAMPS_POST).eq("statut", "en_attente").order("created_at", { ascending: true }).limit(100),
    supabaseAdmin.from("styles_posts").select(CHAMPS_POST).in("statut", ["signale", "masque", "refuse"]).order("created_at", { ascending: false }).limit(60),
    supabaseAdmin.from("communaute_signalements").select("id, style_id, commentaire_id, motif").eq("traite", false).limit(300),
    validationActive(),
  ]);
  const tous = [...(attente || []), ...(autres || [])];
  const enrichis = await enrichir(tous, null);
  const commIds = (signaux || []).map((s) => s.commentaire_id).filter(Boolean);
  const { data: comms } = commIds.length ? await supabaseAdmin.from("styles_commentaires").select("id, texte, user_id").in("id", commIds) : { data: [] };
  res.json({
    validation: reglage,
    publications: enrichis.map((p) => ({ ...p, signalements: (signaux || []).filter((s) => s.style_id === p.id) })),
    commentaires: (comms || []).map((c) => ({ ...c, signalements: (signaux || []).filter((s) => s.commentaire_id === c.id) })),
  });
});

router.put("/admin/posts/:id/statut", async (req, res) => {
  const statut = req.body?.statut;
  if (!UUID.test(req.params.id) || !["actif", "refuse", "masque"].includes(statut)) return res.status(400).json({ error: "Requête invalide" });
  await supabaseAdmin.from("styles_posts").update({ statut, refus_motif: statut === "refuse" ? String(req.body?.motif || "").trim().slice(0, 160) || null : null }).eq("id", req.params.id);
  await supabaseAdmin.from("communaute_signalements").update({ traite: true }).eq("style_id", req.params.id);
  res.json({ ok: true });
});

router.put("/admin/commentaires/:id/classer", async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Requête invalide" });
  await supabaseAdmin.from("communaute_signalements").update({ traite: true }).eq("commentaire_id", req.params.id);
  res.json({ ok: true });
});

router.put("/admin/reglages", completSeulement, async (req, res) => {
  await supabaseAdmin.from("styles_reglages").upsert({ id: 1, validation: !!req.body?.validation });
  res.json({ ok: true });
});

router.get("/admin/categories", async (_req, res) => {
  const { data } = await supabaseAdmin.from("styles_categories").select("*").order("ordre").order("created_at");
  res.json(data || []);
});

function lireCategorie(b) {
  const nom = String(b?.nom || "").trim().slice(0, 40);
  if (!nom) return { erreur: "Donnez un nom au style" };
  const slug = nom.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50);
  return { ligne: { nom, slug, emoji: String(b?.emoji || "👗").trim().slice(0, 8) || "👗", description: String(b?.description || "").trim().slice(0, 160) || null, ordre: Math.max(0, Math.min(999, parseInt(b?.ordre) || 0)), actif: b?.actif !== false } };
}

router.post("/admin/categories", completSeulement, async (req, res) => {
  const r = lireCategorie(req.body);
  if (r.erreur) return res.status(400).json({ error: r.erreur });
  const { data, error } = await supabaseAdmin.from("styles_categories").insert(r.ligne).select().single();
  if (error) return res.status(error.code === "23505" ? 409 : 500).json({ error: error.code === "23505" ? "Ce style existe déjà" : error.message });
  res.status(201).json(data);
});

router.put("/admin/categories/:id", completSeulement, async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide" });
  const r = lireCategorie(req.body);
  if (r.erreur) return res.status(400).json({ error: r.erreur });
  delete r.ligne.slug; // le lien d'un style ne change jamais
  const { data, error } = await supabaseAdmin.from("styles_categories").update(r.ligne).eq("id", req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.delete("/admin/categories/:id", completSeulement, async (req, res) => {
  if (!UUID.test(req.params.id)) return res.status(400).json({ error: "Identifiant invalide" });
  const { count } = await supabaseAdmin.from("styles_posts").select("id", { count: "exact", head: true }).eq("categorie_id", req.params.id);
  if (count) return res.status(409).json({ error: `Ce style contient ${count} publication(s) : désactivez-le plutôt que de le supprimer` });
  await supabaseAdmin.from("styles_categories").delete().eq("id", req.params.id);
  res.json({ ok: true });
});

export default router;
