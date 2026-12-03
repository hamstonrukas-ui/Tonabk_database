import express from "express";
import { verifyAuth, supabaseAdmin } from "../middleware/verifyAuth.js";
import { estAdminSecondaire } from "../middleware/roles.js";
import { ajouterStock, DUREE_RESERVATION_MIN } from "../middleware/stockSolde.js";

const router = express.Router();

function estAdmin(req) {
  return req.user.app_metadata?.role === "admin" || req.user.user_metadata?.role === "admin";
}
function estEquipe(req) {
  return estAdmin(req) || estAdminSecondaire(req);
}

const STATUTS = ["brouillon", "en_attente", "acceptee", "en_route", "livree", "annulee"];

// Anti-abus : un même appareil ne peut pas « vider » un solde en cliquant sur « Livre-moi » en boucle
// (3 demandes maximum par offre pendant la durée de réservation).
const demandesParAppareil = new Map(); // "ip|solde" -> [horodatages]
function limiteAtteinte(req, soldeId) {
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.ip;
  const cle = `${ip}|${soldeId}`;
  const maintenant = Date.now();
  if (demandesParAppareil.size > 5000) demandesParAppareil.clear();
  const recentes = (demandesParAppareil.get(cle) || []).filter((t) => maintenant - t < DUREE_RESERVATION_MIN * 60000);
  if (recentes.length >= 3) {
    demandesParAppareil.set(cle, recentes);
    return true;
  }
  recentes.push(maintenant);
  demandesParAppareil.set(cle, recentes);
  return false;
}

// Le client clique "Livre-moi à la maison" : on crée un brouillon, la discussion se fait sur WhatsApp
router.post("/", async (req, res) => {
  const { produit_id, solde_id, boutique_id, nom_produit, prix, devise } = req.body;

  if (!nom_produit || prix == null) {
    return res.status(400).json({ error: "Produit et prix requis" });
  }

  // Offre en solde : le clic réserve un article. Impossible si le stock est écoulé.
  if (solde_id) {
    const { data: solde } = await supabaseAdmin.from("soldes").select("*").eq("id", solde_id).maybeSingle();
    if (solde && (await ajouterStock(solde)).restant === 0) {
      return res.status(409).json({ error: "Stock écoulé : cette offre n'est plus disponible." });
    }
    if (limiteAtteinte(req, solde_id)) {
      return res.status(429).json({ error: "Vous avez déjà plusieurs demandes en cours pour cette offre." });
    }
  }

  const { data, error } = await supabaseAdmin
    .from("livraisons")
    .insert({
      produit_id: produit_id || null,
      solde_id: solde_id || null,
      boutique_id: boutique_id || null,
      nom_produit,
      prix: Number(prix),
      devise: devise || "USD",
      client_nom: "",
      client_telephone: "",
      client_adresse: "",
      statut: "brouillon",
    })
    .select("id")
    .single();

  if (error) return res.status(500).json({ error: error.message });
  res.status(201).json({ id: data.id });
});

// Le client appuie sur "Démarrer" une fois l'accord conclu : il donne son adresse, la livraison est lancée
router.put("/:id/demarrer", async (req, res) => {
  const { client_nom, client_telephone, client_adresse } = req.body;
  if (!client_nom?.trim() || !client_telephone?.trim() || !client_adresse?.trim()) {
    return res.status(400).json({ error: "Nom, téléphone et adresse requis" });
  }

  // La réservation faite au clic sur « Livre-moi » garde l'article le temps de conclure.
  // Si elle a expiré, on vérifie qu'il reste du stock avant de lancer la livraison.
  const { data: brouillon } = await supabaseAdmin
    .from("livraisons")
    .select("solde_id, created_at")
    .eq("id", req.params.id)
    .eq("statut", "brouillon")
    .maybeSingle();
  if (brouillon?.solde_id) {
    const reservationValide = Date.now() - new Date(brouillon.created_at).getTime() < DUREE_RESERVATION_MIN * 60000;
    if (!reservationValide) {
      const { data: solde } = await supabaseAdmin.from("soldes").select("*").eq("id", brouillon.solde_id).maybeSingle();
      if (solde && (await ajouterStock(solde)).restant === 0) {
        return res.status(409).json({ error: "Stock écoulé : cette offre n'est plus disponible." });
      }
    }
  }

  const { data, error } = await supabaseAdmin
    .from("livraisons")
    .update({
      client_nom: client_nom.trim(),
      client_telephone: client_telephone.trim(),
      client_adresse: client_adresse.trim(),
      statut: "en_attente",
    })
    .eq("id", req.params.id)
    .eq("statut", "brouillon")
    .select("id, statut")
    .maybeSingle();

  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(400).json({ error: "Cette commande est déjà lancée ou introuvable" });
  res.json(data);
});

// Livreur : ses livraisons assignées (équipe uniquement)
router.get("/livreur/mes-livraisons", verifyAuth, async (req, res) => {
  if (!estEquipe(req)) return res.status(403).json({ error: "Réservé à l'équipe" });

  const { data, error } = await supabaseAdmin
    .from("livraisons")
    .select("*")
    .eq("livreur_id", req.user.id)
    .in("statut", ["acceptee", "en_route"])
    .order("created_at", { ascending: true });

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Admin : toutes les livraisons récentes (pour assigner)
router.get("/", verifyAuth, async (req, res) => {
  if (!estAdmin(req)) return res.status(403).json({ error: "Réservé à l'admin" });

  const { data, error } = await supabaseAdmin
    .from("livraisons")
    .select("*")
    .neq("statut", "brouillon")
    .order("created_at", { ascending: false })
    .limit(100);

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ---------- Équipe : retrouver les demandes « Livre-moi » ----------
const REF = /^[0-9a-f]{8}$/i;

// Ajoute à chaque demande la photo de l'article et les coordonnées de la boutique
async function enrichir(lignes) {
  const pids = [...new Set(lignes.map((l) => l.produit_id).filter(Boolean))];
  const bids = [...new Set(lignes.map((l) => l.boutique_id).filter(Boolean))];
  const [p, b] = await Promise.all([
    pids.length ? supabaseAdmin.from("produits").select("id, photo_thumb_url, photo_url, boutique_id").in("id", pids) : { data: [] },
    bids.length ? supabaseAdmin.from("boutiques").select("id, nom, telephone, quartier, commune").in("id", bids) : { data: [] },
  ]);
  const prod = new Map((p.data || []).map((x) => [x.id, x]));
  const bout = new Map((b.data || []).map((x) => [x.id, x]));
  // Boutique retrouvée par l'article si la demande ne la contenait pas
  const manquantes = [...new Set((p.data || []).map((x) => x.boutique_id).filter((id) => id && !bout.has(id)))];
  if (manquantes.length) {
    const { data: b2 } = await supabaseAdmin.from("boutiques").select("id, nom, telephone, quartier, commune").in("id", manquantes);
    (b2 || []).forEach((x) => bout.set(x.id, x));
  }
  return lignes.map((l) => {
    const pr = prod.get(l.produit_id);
    return { ...l, ref: String(l.id).slice(0, 8), photo: pr?.photo_thumb_url || pr?.photo_url || null, boutique: bout.get(l.boutique_id || pr?.boutique_id) || null };
  });
}

// Demandes « Livre-moi » pas encore lancées (le client a écrit sur WhatsApp mais n'a pas donné son adresse)
router.get("/demandes", verifyAuth, async (req, res) => {
  if (!estEquipe(req)) return res.status(403).json({ error: "Réservé à l'équipe" });
  const { data, error } = await supabaseAdmin.from("livraisons").select("*").eq("statut", "brouillon").order("created_at", { ascending: false }).limit(300);
  if (error) return res.status(500).json({ error: error.message });
  res.json(await enrichir(data || []));
});

// Retrouver une commande par sa référence (les 8 premiers caractères), quel que soit son statut
router.get("/ref/:ref", verifyAuth, async (req, res) => {
  if (!estEquipe(req)) return res.status(403).json({ error: "Réservé à l'équipe" });
  const ref = String(req.params.ref || "").trim().toLowerCase();
  if (!REF.test(ref)) return res.status(400).json({ error: "Référence invalide (8 caractères)" });
  const { data, error } = await supabaseAdmin.from("livraisons").select("*")
    .gte("id", `${ref}-0000-0000-0000-000000000000`).lte("id", `${ref}-ffff-ffff-ffff-ffffffffffff`).limit(5);
  if (error) return res.status(500).json({ error: error.message });
  if (!data?.length) return res.status(404).json({ error: "Aucune commande avec cette référence" });
  res.json(await enrichir(data));
});

// L'équipe lance la livraison après l'accord sur WhatsApp : elle saisit nom, téléphone et adresse du client
router.put("/:id/lancer", verifyAuth, async (req, res) => {
  if (!estEquipe(req)) return res.status(403).json({ error: "Réservé à l'équipe" });
  const { client_nom, client_telephone, client_adresse } = req.body || {};
  if (!client_nom?.trim() || !client_telephone?.trim() || !client_adresse?.trim()) return res.status(400).json({ error: "Nom, téléphone et adresse requis" });
  const { data, error } = await supabaseAdmin.from("livraisons")
    .update({ client_nom: client_nom.trim(), client_telephone: client_telephone.trim(), client_adresse: client_adresse.trim(), statut: "en_attente" })
    .eq("id", req.params.id).eq("statut", "brouillon").select("id, statut").maybeSingle();
  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(400).json({ error: "Cette demande est déjà lancée ou introuvable" });
  res.json(data);
});

// Suivi public d'une livraison (le lien contient l'identifiant, impossible à deviner)
router.get("/:id", async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from("livraisons")
    .select("id, nom_produit, prix, devise, client_adresse, statut, lat_livreur, lng_livreur, derniere_position_le, livreur_id, created_at")
    .eq("id", req.params.id)
    .single();

  if (error || !data) return res.status(404).json({ error: "Livraison introuvable" });

  let livreur_nom = null;
  if (data.livreur_id) {
    const { data: u } = await supabaseAdmin.auth.admin.getUserById(data.livreur_id);
    livreur_nom = u?.user?.user_metadata?.nom || null;
  }
  const { livreur_id, ...publique } = data;
  res.json({ ...publique, livreur_nom });
});

// Admin : assigner un livreur
router.put("/:id/assigner", verifyAuth, async (req, res) => {
  if (!estAdmin(req)) return res.status(403).json({ error: "Réservé à l'admin" });

  const { livreur_id } = req.body;
  const { data, error } = await supabaseAdmin
    .from("livraisons")
    .update({ livreur_id, statut: "acceptee" })
    .eq("id", req.params.id)
    .select()
    .single();

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Livreur (ou admin) : changer le statut
router.put("/:id/statut", verifyAuth, async (req, res) => {
  if (!estEquipe(req)) return res.status(403).json({ error: "Réservé à l'équipe" });
  const { statut } = req.body;
  if (!STATUTS.includes(statut)) return res.status(400).json({ error: "Statut invalide" });

  const { data: livraison } = await supabaseAdmin.from("livraisons").select("livreur_id").eq("id", req.params.id).single();
  if (!livraison) return res.status(404).json({ error: "Livraison introuvable" });
  if (!estAdmin(req) && livraison.livreur_id !== req.user.id) {
    return res.status(403).json({ error: "Cette livraison ne vous est pas assignée" });
  }

  const { data, error } = await supabaseAdmin
    .from("livraisons").update({ statut }).eq("id", req.params.id).select().single();

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Livreur : envoyer sa position en direct
router.put("/:id/position", verifyAuth, async (req, res) => {
  if (!estEquipe(req)) return res.status(403).json({ error: "Réservé à l'équipe" });
  const { lat, lng } = req.body;
  if (lat == null || lng == null) return res.status(400).json({ error: "Position requise" });

  const { data: livraison } = await supabaseAdmin.from("livraisons").select("livreur_id").eq("id", req.params.id).single();
  if (!livraison || livraison.livreur_id !== req.user.id) {
    return res.status(403).json({ error: "Cette livraison ne vous est pas assignée" });
  }

  const { error } = await supabaseAdmin
    .from("livraisons")
    .update({ lat_livreur: lat, lng_livreur: lng, derniere_position_le: new Date().toISOString() })
    .eq("id", req.params.id);

  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

export default router;
