import { createClient } from "@supabase/supabase-js";

export const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export async function verifyAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  const token = authHeader?.split(" ")[1];

  if (!token) {
    return res.status(401).json({ error: "Non authentifié" });
  }

  const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);

  if (error || !user) {
    return res.status(401).json({ error: "Token invalide ou expiré" });
  }

  // Compte créé automatiquement (visiteur qui publie un style) : il n'a accès qu'aux Styles,
  // jamais aux boutiques, commandes, requêtes ou à l'admin.
  const automatique = user.is_anonymous === true || user.app_metadata?.provider === "anonymous";
  if (automatique && !String(req.baseUrl || "").startsWith("/api/styles")) {
    return res.status(403).json({ error: "Créez un compte pour utiliser cette fonction" });
  }

  req.user = user;
  next();
}
