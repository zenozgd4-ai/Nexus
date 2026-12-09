// Connexion par lien magique (email via Resend) et sessions

import {
  cleanKey, now, json, error, randomToken, newId, sha256, getCookie, isEmail, readJson, HttpError,
  SESSION_COOKIE, SESSION_DAYS, sessionCookie
} from "./lib.js";

const LINK_MINUTES = 15;
const MAX_LINKS_PER_HOUR = 5;

// La connexion est active dès que la clé Resend est configurée
export const authEnabled = env => Boolean(env && env.RESEND_API_KEY && env.DB);

function allowed(env, email) {
  const list = (env.ALLOWED_EMAILS || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  return list.length === 0 || list.includes(email);
}

export async function getUser(request, env) {
  if (!env.DB) return null;
  const sid = getCookie(request, SESSION_COOKIE);
  if (!sid) return null;
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.plan, u.lang FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id_hash = ? AND s.expires_at > ?`
  ).bind(await sha256(sid), now()).first();
  return row || null;
}

function appUrl(request, env) {
  return (env.APP_URL || new URL(request.url).origin).replace(/\/$/, "");
}

function emailHtml(link, en) {
  return `<!doctype html><html><body style="margin:0;background:#0e1114;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#e8ecf0">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 16px"><tr><td align="center">
    <table width="100%" style="max-width:440px;background:#14181d;border:1px solid #232a32;border-radius:16px;padding:32px">
      <tr><td style="font-size:13px;letter-spacing:.24em;font-weight:700;color:#e09f5a">NEXUS</td></tr>
      <tr><td style="padding-top:18px;font-size:20px;font-weight:600">${en ? "Your sign-in link" : "Ton lien de connexion"}</td></tr>
      <tr><td style="padding-top:10px;font-size:14px;line-height:1.55;color:#9aa6b2">${en ? `Tap the button to sign in to Nexus. The link is valid for ${LINK_MINUTES} minutes and works only once.` : `Touche le bouton pour te connecter à Nexus. Le lien est valable ${LINK_MINUTES} minutes et ne fonctionne qu'une fois.`}</td></tr>
      <tr><td style="padding-top:24px"><a href="${link}" style="display:inline-block;background:#e09f5a;color:#1a1208;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:12px">${en ? "Sign in" : "Se connecter"}</a></td></tr>
      <tr><td style="padding-top:24px;font-size:12px;line-height:1.5;color:#6b7785">${en ? "If you didn't request this link, just ignore this email." : "Si tu n'as pas demandé ce lien, ignore simplement cet email."}</td></tr>
    </table>
  </td></tr></table></body></html>`;
}

// POST /api/auth/request { email }
export async function requestLink(request, env) {
  const body = await readJson(request, 4096);
  const email = String(body.email || "").trim().toLowerCase();
  const en = body.lang === "en";
  if (!isEmail(email)) throw new HttpError(400, "Adresse email invalide");

  // Même réponse que l'adresse soit autorisée ou non : on ne révèle pas qui a accès
  const ok = json({ ok: true });
  if (!allowed(env, email)) return ok;

  const since = now() - 3600_000;
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM login_tokens WHERE email = ? AND created_at > ?")
    .bind(email, since).first();
  if (recent && recent.n >= MAX_LINKS_PER_HOUR) throw new HttpError(429, "Trop de demandes. Réessaie dans une heure.");

  const token = randomToken(32);
  const tokenHash = await sha256(token);
  await env.DB.prepare("INSERT INTO login_tokens (token_hash, email, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(tokenHash, email, now() + LINK_MINUTES * 60_000, now()).run();

  const link = `${appUrl(request, env)}/auth/verify?token=${encodeURIComponent(token)}`;
  const res = await fetch((env.RESEND_BASE_URL || "https://api.resend.com") + "/emails", {
    method: "POST",
    headers: { "authorization": `Bearer ${cleanKey(env.RESEND_API_KEY)}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: env.EMAIL_FROM || "Nexus <connexion@oncontrol.app>",
      to: [email],
      subject: en ? "Your Nexus sign-in link" : "Ton lien de connexion à Nexus",
      html: emailHtml(link, en),
      text: en ? `Sign in to Nexus (link valid for ${LINK_MINUTES} minutes): ${link}` : `Connecte-toi à Nexus (lien valable ${LINK_MINUTES} minutes) : ${link}`
    })
  });
  if (!res.ok) {
    // Un envoi raté ne compte pas dans la limite de demandes
    await env.DB.prepare("DELETE FROM login_tokens WHERE token_hash = ?").bind(tokenHash).run();
    const detail = await res.text().catch(() => "");
    console.error("Resend", res.status, detail.slice(0, 300));
    let reason = "";
    try { reason = (JSON.parse(detail).message || "").slice(0, 160); } catch (_) {}
    const hint = res.status === 401 ? "clé Resend invalide"
      : res.status === 403 ? "clé Resend sans droit d'envoi pour ce domaine"
      : res.status === 422 ? "adresse d'expédition refusée par Resend"
      : "erreur Resend " + res.status;
    throw new HttpError(502, `L'email n'a pas pu être envoyé (${hint}${reason ? " : " + reason : ""}).`, "email_failed");
  }
  return ok;
}

// GET /auth/verify?token=… : ouvre une session puis renvoie vers le chat
export async function verifyLink(request, env) {
  const url = new URL(request.url);
  const token = url.searchParams.get("token") || "";
  const fail = reason => Response.redirect(`${url.origin}/login?e=${reason}`, 302);
  if (!token || token.length > 100) return fail("invalid");

  const hash = await sha256(token);
  // Consommation atomique du jeton : un seul usage possible
  const row = await env.DB.prepare(
    "UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING email"
  ).bind(now(), hash, now()).first();
  if (!row) return fail("expired");

  const email = row.email;
  let user = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (!user) {
    user = { id: newId() };
    await env.DB.prepare("INSERT INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)")
      .bind(user.id, email, email.split("@")[0], now()).run();
  }

  const sid = randomToken(32);
  const maxAge = SESSION_DAYS * 86400;
  await env.DB.prepare("INSERT INTO sessions (id_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(sid), user.id, now() + maxAge * 1000, now()).run();

  // Ménage : jetons et sessions expirés
  await env.DB.batch([
    env.DB.prepare("DELETE FROM login_tokens WHERE expires_at < ?").bind(now() - 86400_000),
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now())
  ]);

  return new Response(null, { status: 302, headers: { location: "/", "set-cookie": sessionCookie(sid, maxAge) } });
}

// POST /api/auth/logout
export async function logout(request, env) {
  const sid = getCookie(request, SESSION_COOKIE);
  if (sid && env.DB) await env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(await sha256(sid)).run();
  return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
}

export { error };
