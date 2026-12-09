// Connexion Stripe (clé restreinte en lecture seule) et agents qui surveillent les paiements
//
// Sécurité :
//   - seules les clés restreintes (rk_live_… / rk_test_…) sont acceptées, jamais la clé secrète sk_ ;
//   - la clé est chiffrée en base (AES-GCM, clé TOKEN_KEY), comme les jetons Gmail ;
//   - Nexus n'appelle que des routes GET : aucun paiement, remboursement ou modification ;
//   - les alertes partent uniquement vers l'adresse du compte Nexus.

import { now, json, readJson, HttpError } from "./lib.js";
import { seal, unseal } from "./gmail.js";

const apiBase = env => (env.STRIPE_API_BASE || "https://api.stripe.com").replace(/\/$/, "");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TZ = "Europe/Lisbon";
const KEY_RE = /^rk_(live|test)_[A-Za-z0-9]{16,}$/;
const ZERO_DECIMAL = new Set(["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf"]);

// Ressources lues par Nexus, et à quoi elles servent
export const STRIPE_PERMS = [
  { id: "charges", path: "/v1/charges?limit=1", need: true },
  { id: "disputes", path: "/v1/disputes?limit=1", need: true },
  { id: "events", path: "/v1/events?limit=1", need: false },
  { id: "webhook_endpoints", path: "/v1/webhook_endpoints?limit=1", need: false }
];
const PERM_LABEL = {
  charges: ["Charges", "Charges"], disputes: ["Disputes", "Disputes"],
  events: ["Events", "Events"], webhook_endpoints: ["Webhook Endpoints", "Webhook Endpoints"]
};

class StripeError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function sget(env, key, path) {
  let res;
  try {
    res = await fetch(apiBase(env) + path, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(12_000)
    });
  } catch (e) { throw new StripeError(0, "Stripe injoignable"); }
  if (!res.ok) {
    let msg = "";
    try { msg = ((await res.json()).error || {}).message || ""; } catch (_) {}
    throw new StripeError(res.status, msg.slice(0, 200));
  }
  return res.json();
}

const dashboard = (live, path) => `https://dashboard.stripe.com/${live ? "" : "test/"}${path}`;
export function money(amount, currency, en) {
  const c = String(currency || "eur").toLowerCase();
  const v = ZERO_DECIMAL.has(c) ? amount : amount / 100;
  try { return new Intl.NumberFormat(en ? "en-GB" : "fr-FR", { style: "currency", currency: c.toUpperCase() }).format(v); }
  catch (_) { return `${v} ${c.toUpperCase()}`; }
}
const esc = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const shortDate = (ms, en) => new Date(ms).toLocaleDateString(en ? "en-GB" : "fr-FR", { day: "numeric", month: "long", timeZone: TZ });

// ---------- Connexion ----------
async function wakeStripeAgents(env, userId, t) {
  await env.DB.prepare("UPDATE agents SET next_run_at = ? WHERE user_id = ? AND (spec LIKE '%stripe%' OR spec LIKE '%Stripe%' OR spec IS NULL) AND status != 'Pause'")
    .bind(t, userId).run();
}

// POST /api/connections/stripe  { key }
export async function connectStripe(request, env, user) {
  if (!env.TOKEN_KEY) throw new HttpError(503, "La connexion Stripe n'est pas encore configurée côté serveur.");
  const body = await readJson(request, 4096);
  const key = String(body.key || "").trim().replace(/^Bearer\s+/i, "").replace(/^["']+|["']+$/g, "");
  if (/^sk_(live|test)_/.test(key)) throw new HttpError(400, "C'est la clé secrète complète. Crée plutôt une clé restreinte en lecture seule (elle commence par rk_).", "secret_key");
  if (/^pk_(live|test)_/.test(key)) throw new HttpError(400, "C'est la clé publiable. Il faut une clé restreinte en lecture seule (elle commence par rk_).", "publishable_key");
  if (!KEY_RE.test(key)) throw new HttpError(400, "Clé non reconnue. Colle la clé restreinte complète, elle commence par rk_live_ ou rk_test_.", "format");

  // On vérifie chaque ressource utile : les deux premières sont indispensables
  const perms = [];
  for (const p of STRIPE_PERMS) {
    try { await sget(env, key, p.path); perms.push(p.id); }
    catch (e) {
      if (e.status === 401) throw new HttpError(400, "Stripe refuse cette clé : elle est invalide ou a été supprimée.", "invalid_key");
      if (e.status === 403) { if (p.need) throw new HttpError(400, `Il manque le droit « Lecture » sur ${PERM_LABEL[p.id][0]} dans cette clé.`, "missing_" + p.id); continue; }
      throw new HttpError(502, "Stripe ne répond pas pour l'instant. Réessaie dans un instant.", "stripe_down");
    }
  }
  const live = key.startsWith("rk_live_");
  let account = null;
  try {
    const a = await sget(env, key, "/v1/account");
    account = (a.settings && a.settings.dashboard && a.settings.dashboard.display_name) || (a.business_profile && a.business_profile.name) || a.email || a.id;
  } catch (_) {}
  account = account || "Stripe";

  const t = now();
  const sealed = await seal(env, key);
  const scopes = JSON.stringify({ live, perms, last4: key.slice(-4) });
  const existing = await env.DB.prepare("SELECT id FROM connections WHERE user_id = ? AND provider = 'stripe'").bind(user.id).first();
  if (existing) {
    await env.DB.prepare("UPDATE connections SET account = ?, access_token = ?, scopes = ?, status = 'active', state = '{}', updated_at = ? WHERE id = ?")
      .bind(account, sealed, scopes, t, existing.id).run();
  } else {
    await env.DB.prepare(
      "INSERT INTO connections (id, user_id, provider, account, access_token, scopes, status, state, created_at, updated_at) VALUES (?, ?, 'stripe', ?, ?, ?, 'active', '{}', ?, ?)"
    ).bind(crypto.randomUUID(), user.id, account, sealed, scopes, t, t).run();
  }
  await wakeStripeAgents(env, user.id, t);
  return json({ ok: true, connection: { account, status: "active", live, perms, last4: key.slice(-4) } });
}

// DELETE /api/connections/stripe — la clé est effacée (l'utilisateur peut aussi la révoquer chez Stripe)
export async function disconnectStripe(env, user) {
  await env.DB.prepare("DELETE FROM connections WHERE user_id = ? AND provider = 'stripe'").bind(user.id).run();
  await wakeStripeAgents(env, user.id, now());
  return json({ ok: true });
}

export async function stripeInfo(env, userId) {
  if (!env.DB) return null;
  const c = await env.DB.prepare("SELECT account, status, scopes FROM connections WHERE user_id = ? AND provider = 'stripe'").bind(userId).first();
  if (!c) return null;
  let s = {};
  try { s = JSON.parse(c.scopes || "{}"); } catch (_) {}
  return { account: c.account, status: c.status, live: !!s.live, perms: s.perms || [], last4: s.last4 || "" };
}

// ---------- Agents ----------
// Renvoie { status, situation, ok, alert, waiting, nextAt? } ; « state » est modifié sur place
export async function runStripeAgent(env, a, spec, state, t, force, mail, en) {
  const L = (fr, e) => en ? e : fr;
  const c = await env.DB.prepare("SELECT id, access_token, status, scopes FROM connections WHERE user_id = ? AND provider = 'stripe'").bind(a.user_id).first();
  if (!c) return { status: "En attente", situation: L("Prêt · connecte Stripe depuis ton compte pour démarrer", "Ready · connect Stripe from your account to start"), ok: true, waiting: true };
  if (c.status !== "active") return { status: "Alerte", situation: L("Clé Stripe refusée · reconnecte Stripe depuis ton compte", "Stripe key rejected · reconnect Stripe from your account"), ok: false, waiting: true };
  let scopes = {};
  try { scopes = JSON.parse(c.scopes || "{}"); } catch (_) {}
  const key = await unseal(env, c.access_token);
  const live = key.startsWith("rk_live_");

  try {
    return spec.type === "stripe_webhooks"
      ? await webhooksPass(env, key, live, a, state, t, mail, en, L)
      : await paymentsPass(env, key, live, a, state, t, mail, en, L);
  } catch (e) {
    if (e instanceof StripeError && e.status === 401) {
      await env.DB.prepare("UPDATE connections SET status = 'expired', updated_at = ? WHERE id = ?").bind(t, c.id).run();
      return { status: "Alerte", situation: L("Clé Stripe refusée · reconnecte Stripe depuis ton compte", "Stripe key rejected · reconnect Stripe from your account"), ok: false, waiting: true };
    }
    if (e instanceof StripeError && e.status === 403) {
      const what = spec.type === "stripe_webhooks" ? "Events, Webhook Endpoints" : "Charges, Disputes";
      return { status: "En attente", situation: L(`Droit de lecture manquant dans la clé Stripe (${what}) · reconnecte Stripe avec une clé complète`, `Missing read permission in the Stripe key (${what}) · reconnect Stripe with a complete key`), ok: false, waiting: true };
    }
    return { status: "En cours", situation: L("Stripe ne répond pas, nouvel essai dans 5 min", "Stripe isn't responding, retrying in 5 min"), ok: false, nextAt: t + 5 * MIN };
  }
}

// Paiements échoués, nouveaux litiges et litiges à traiter bientôt
async function paymentsPass(env, key, live, a, state, t, mail, en, L) {
  const since = Math.floor((t - DAY) / 1000);
  const charges = (await sget(env, key, `/v1/charges?limit=100&created[gte]=${since}`)).data || [];
  const disputes = (await sget(env, key, `/v1/disputes?limit=50&created[gte]=${Math.floor((t - 120 * DAY) / 1000)}`)).data || [];

  const first = !state.lastSeen;
  const lastSeen = state.lastSeen || Math.floor(t / 1000);
  const ok = charges.filter(x => x.status === "succeeded" && !x.refunded);
  const failed = charges.filter(x => x.status === "failed");
  const totals = {};
  ok.forEach(x => { totals[x.currency] = (totals[x.currency] || 0) + x.amount; });
  const totalTxt = Object.entries(totals).map(([cur, v]) => money(v, cur, en)).join(" + ") || money(0, "eur", en);

  const open = disputes.filter(d => /needs_response|warning_needs_response/.test(d.status));
  const newFailed = first ? [] : failed.filter(x => x.created > lastSeen).slice(0, 10);
  const newDisputes = first ? [] : disputes.filter(d => d.created > lastSeen).slice(0, 10);
  // Litiges dont la date limite de réponse arrive dans moins de 3 jours (une alerte par litige)
  const warned = new Set(state.dueWarned || []);
  const dueSoon = open.filter(d => {
    const due = d.evidence_details && d.evidence_details.due_by;
    return due && due * 1000 - t < 3 * DAY && !warned.has(d.id) && !newDisputes.some(n => n.id === d.id);
  });

  const lines = [];
  const who = x => esc((x.billing_details && x.billing_details.email) || x.receipt_email || (x.billing_details && x.billing_details.name) || L("client inconnu", "unknown customer"));
  if (newFailed.length) {
    lines.push(L(`<b>${newFailed.length} paiement${newFailed.length > 1 ? "s" : ""} échoué${newFailed.length > 1 ? "s" : ""} :</b>`, `<b>${newFailed.length} failed payment${newFailed.length > 1 ? "s" : ""}:</b>`) + "<br>" +
      newFailed.map(x => `${money(x.amount, x.currency, en)} · ${who(x)} · ${esc(x.failure_message || x.outcome && x.outcome.seller_message || "")} · <a href="${dashboard(live, "payments/" + (x.payment_intent || x.id))}">${L("voir", "view")}</a>`).join("<br>"));
  }
  if (newDisputes.length) {
    lines.push(L(`<b>${newDisputes.length} nouveau${newDisputes.length > 1 ? "x" : ""} litige${newDisputes.length > 1 ? "s" : ""} :</b>`, `<b>${newDisputes.length} new dispute${newDisputes.length > 1 ? "s" : ""}:</b>`) + "<br>" +
      newDisputes.map(d => `${money(d.amount, d.currency, en)} · ${esc(d.reason || "")}${d.evidence_details && d.evidence_details.due_by ? L(` · réponse avant le ${shortDate(d.evidence_details.due_by * 1000, en)}`, ` · respond by ${shortDate(d.evidence_details.due_by * 1000, en)}`) : ""} · <a href="${dashboard(live, "disputes/" + d.id)}">${L("voir", "view")}</a>`).join("<br>"));
  }
  if (dueSoon.length) {
    lines.push(L("<b>Litiges à traiter très vite :</b>", "<b>Disputes to handle very soon:</b>") + "<br>" +
      dueSoon.map(d => `${money(d.amount, d.currency, en)} · ${L("réponse avant le", "respond by")} ${shortDate(d.evidence_details.due_by * 1000, en)} · <a href="${dashboard(live, "disputes/" + d.id)}">${L("voir", "view")}</a>`).join("<br>"));
  }

  let alert = false;
  if (lines.length) {
    lines.push(L("Nexus lit Stripe en lecture seule : rien n'est remboursé ni modifié sans toi.", "Nexus reads Stripe read-only: nothing is refunded or changed without you."));
    const subject = newDisputes.length || dueSoon.length
      ? L(`Litige Stripe à traiter`, `Stripe dispute to handle`)
      : L(`${newFailed.length} paiement${newFailed.length > 1 ? "s" : ""} échoué${newFailed.length > 1 ? "s" : ""} sur Stripe`, `${newFailed.length} failed payment${newFailed.length > 1 ? "s" : ""} on Stripe`);
    alert = await mail(subject, [L(`<b>${esc(a.name)}</b> (${a.code}) :`, `<b>${esc(a.name)}</b> (${a.code}):`), ...lines]);
  }
  // Un litige déjà signalé (nouveau ou bientôt dû) ne déclenche plus d'alerte « à traiter vite »
  const soon = d => d.evidence_details && d.evidence_details.due_by && d.evidence_details.due_by * 1000 - t < 3 * DAY;
  [...dueSoon, ...newDisputes.filter(soon)].forEach(d => warned.add(d.id));
  state.dueWarned = [...warned].filter(id => open.some(d => d.id === id)).slice(-50);
  const newest = Math.max(lastSeen, ...charges.map(x => x.created), ...disputes.map(d => d.created));
  state.lastSeen = newest;

  const situation = (live ? "" : L("Mode test · ", "Test mode · ")) + L(
    `24 h : ${ok.length} paiement${ok.length > 1 ? "s" : ""} réussi${ok.length > 1 ? "s" : ""} (${totalTxt}) · ${failed.length} échec${failed.length > 1 ? "s" : ""} · ${open.length} litige${open.length > 1 ? "s" : ""} à traiter`,
    `24 h: ${ok.length} successful payment${ok.length !== 1 ? "s" : ""} (${totalTxt}) · ${failed.length} failed · ${open.length} dispute${open.length !== 1 ? "s" : ""} to handle`);
  return { status: open.length ? "Alerte" : "En cours", situation, ok: !open.length, alert };
}

// Webhooks : points de terminaison désactivés et livraisons en échec
async function webhooksPass(env, key, live, a, state, t, mail, en, L) {
  const endpoints = (await sget(env, key, "/v1/webhook_endpoints?limit=100")).data || [];
  const failedEv = (await sget(env, key, `/v1/events?limit=100&delivery_success=false&created[gte]=${Math.floor((t - DAY) / 1000)}`)).data || [];
  const disabled = endpoints.filter(e => e.status !== "enabled");
  const failing = failedEv.length;
  const sig = disabled.map(e => e.id).sort().join(",") + "|" + (failing > 0);
  let alert = false;
  if ((disabled.length || failing) && state.sig !== sig) {
    const lines = [L(`<b>${esc(a.name)}</b> (${a.code}) :`, `<b>${esc(a.name)}</b> (${a.code}):`)];
    if (disabled.length) lines.push(L(`<b>${disabled.length} webhook${disabled.length > 1 ? "s" : ""} désactivé${disabled.length > 1 ? "s" : ""} :</b>`, `<b>${disabled.length} disabled webhook${disabled.length > 1 ? "s" : ""}:</b>`) + "<br>" +
      disabled.map(e => `${esc(e.url)} · <a href="${dashboard(live, "webhooks/" + e.id)}">${L("voir", "view")}</a>`).join("<br>"));
    if (failing) lines.push(L(`<b>${failing}${failing >= 100 ? "+" : ""} événement${failing > 1 ? "s" : ""} non livré${failing > 1 ? "s" : ""} ces dernières 24 h.</b> Stripe réessaie automatiquement pendant 3 jours ; vérifie que ton serveur répond bien.`,
      `<b>${failing}${failing >= 100 ? "+" : ""} event${failing > 1 ? "s" : ""} not delivered in the last 24 h.</b> Stripe retries automatically for 3 days; check that your server responds.`) +
      `<br><a href="${dashboard(live, "webhooks")}">${L("Ouvrir les webhooks dans Stripe", "Open webhooks in Stripe")}</a>`);
    alert = await mail(L("Webhooks Stripe en échec", "Stripe webhooks failing"), lines);
  }
  state.sig = sig;
  const active = endpoints.length - disabled.length;
  const situation = (live ? "" : L("Mode test · ", "Test mode · ")) + (endpoints.length
    ? L(`${active} webhook${active > 1 ? "s" : ""} actif${active > 1 ? "s" : ""}${disabled.length ? ` · ${disabled.length} désactivé${disabled.length > 1 ? "s" : ""}` : ""} · ${failing} livraison${failing > 1 ? "s" : ""} en échec sur 24 h`,
        `${active} active webhook${active !== 1 ? "s" : ""}${disabled.length ? ` · ${disabled.length} disabled` : ""} · ${failing} failed deliver${failing === 1 ? "y" : "ies"} in 24 h`)
    : L("Aucun webhook configuré dans Stripe", "No webhook configured in Stripe"));
  const bad = disabled.length > 0 || failing > 0;
  return { status: bad ? "Alerte" : "En cours", situation, ok: !bad, alert };
}
