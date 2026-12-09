// Connexion Cloudflare (jeton d'API en lecture seule) et agents qui surveillent le trafic
//
// Sécurité :
//   - seuls les jetons d'API sont acceptés ; la clé API globale (37 caractères hexadécimaux),
//     qui ouvre tout le compte, est refusée ;
//   - le jeton est chiffré en base (AES-GCM, clé TOKEN_KEY) ;
//   - Nexus ne fait que des lectures : des GET sur l'API, et des requêtes GraphQL Analytics
//     (POST /graphql, qui ne fait que lire) ; aucun réglage, DNS, cache ou Worker n'est modifié.

import { now, json, readJson, HttpError } from "./lib.js";
import { seal, unseal } from "./gmail.js";

const apiBase = env => (env.CLOUDFLARE_API_BASE || "https://api.cloudflare.com/client/v4").replace(/\/$/, "");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const TOKEN_RE = /^[A-Za-z0-9_-]{40,}$/;
const MAX_ZONES = 5;
// Seuils d'incident sur la fenêtre observée
const RATE_ON = 0.05, MIN_ERR = 20, RATE_OFF = 0.02;
const W_RATE_ON = 0.05, W_MIN_ERR = 10;

class CfError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

async function cget(env, token, path) {
  let res;
  try {
    res = await fetch(apiBase(env) + path, {
      headers: { authorization: `Bearer ${token}`, "user-agent": "Nexus-agents" },
      signal: AbortSignal.timeout(12_000)
    });
  } catch (e) { throw new CfError(0, "Cloudflare injoignable"); }
  let body = null;
  try { body = await res.json(); } catch (_) {}
  if (!res.ok || (body && body.success === false)) {
    const err = body && body.errors && body.errors[0];
    throw new CfError(res.ok ? 400 : res.status, (err && err.message || "").slice(0, 200), err && err.code);
  }
  return body;
}

// Lecture GraphQL Analytics (lecture seule)
async function gql(env, token, query, variables) {
  let res;
  try {
    res = await fetch(apiBase(env) + "/graphql", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "Nexus-agents" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(15_000)
    });
  } catch (e) { throw new CfError(0, "Cloudflare injoignable"); }
  if (res.status === 401 || res.status === 403) throw new CfError(res.status, "refusé");
  if (!res.ok) throw new CfError(res.status, "GraphQL " + res.status);
  const body = await res.json();
  if (body.errors && body.errors.length) {
    const m = String(body.errors[0].message || "");
    throw new CfError(/authoriz|access|permission/i.test(m) ? 403 : 400, m.slice(0, 200), "gql");
  }
  return body.data;
}

const ZONE_Q = `query Z($zones: [string!], $since: Time!, $until: Time!) {
  viewer { zones(filter: { zoneTag_in: $zones }) { zoneTag
    httpRequestsAdaptiveGroups(limit: 200, filter: { datetime_geq: $since, datetime_lt: $until }) { count dimensions { edgeResponseStatus } } } } }`;
const HOST_Q = `query H($zone: string!, $host: string!, $since: Time!, $until: Time!) {
  viewer { zones(filter: { zoneTag: $zone }) {
    httpRequestsAdaptiveGroups(limit: 200, filter: { datetime_geq: $since, datetime_lt: $until, clientRequestHTTPHost: $host }) { count dimensions { edgeResponseStatus } } } } }`;
const WORKERS_Q = `query W($acc: string!, $since: Time!, $until: Time!) {
  viewer { accounts(filter: { accountTag: $acc }) {
    workersInvocationsAdaptive(limit: 100, filter: { datetime_geq: $since, datetime_lt: $until }) { sum { requests errors } dimensions { scriptName } } } } }`;

const esc = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const iso = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const pct = (n, d) => d ? Math.round(n / d * 1000) / 10 : 0;
const fmtPct = (x, en) => en ? `${x} %` : `${String(x).replace(".", ",")} %`;

// Ce que veut dire chaque code d'erreur, pour un fondateur
const CODE_FR = {
  500: "erreur dans ton application (bug côté serveur)",
  502: "ton serveur a renvoyé une réponse invalide à Cloudflare",
  503: "ton serveur ou ton application est indisponible (surcharge ou maintenance)",
  504: "ton serveur a mis trop de temps à répondre",
  520: "ton serveur d'origine a renvoyé une réponse vide ou inattendue",
  521: "ton serveur d'origine refuse la connexion (arrêté ou bloqué par un pare-feu)",
  522: "ton serveur d'origine ne répond pas à temps (arrêté, surchargé ou injoignable)",
  523: "ton serveur d'origine est injoignable (adresse DNS ou réseau)",
  524: "ton serveur d'origine répond trop lentement (plus de 100 s)",
  525: "la connexion sécurisée entre Cloudflare et ton serveur échoue (SSL)",
  526: "le certificat SSL de ton serveur d'origine n'est pas valide",
  530: "Cloudflare n'arrive pas à joindre l'origine (souvent un tunnel arrêté)"
};
const CODE_EN = {
  500: "an error in your application (server-side bug)",
  502: "your server sent an invalid response to Cloudflare",
  503: "your server or application is unavailable (overload or maintenance)",
  504: "your server took too long to respond",
  520: "your origin server returned an empty or unexpected response",
  521: "your origin server refuses the connection (down or blocked by a firewall)",
  522: "your origin server doesn't respond in time (down, overloaded or unreachable)",
  523: "your origin server is unreachable (DNS address or network)",
  524: "your origin server responds too slowly (over 100 s)",
  525: "the secure connection between Cloudflare and your server fails (SSL)",
  526: "your origin server's SSL certificate is invalid",
  530: "Cloudflare can't reach the origin (often a stopped tunnel)"
};
const explain = (code, en) => (en ? CODE_EN : CODE_FR)[code] || (en ? "a server error" : "une erreur serveur");

function tally(groups) {
  const out = { total: 0, err5: 0, origin: 0, codes: {} };
  (groups || []).forEach(g => {
    const s = g.dimensions && g.dimensions.edgeResponseStatus, n = g.count || 0;
    out.total += n;
    if (s >= 500 && s <= 599) { out.err5 += n; out.codes[s] = (out.codes[s] || 0) + n; if (s >= 520) out.origin += n; }
  });
  out.rate = out.total ? out.err5 / out.total : 0;
  out.top = Object.entries(out.codes).sort((a, b) => b[1] - a[1]).map(([c, n]) => ({ code: +c, n }));
  return out;
}

// Une ligne de diagnostic lisible : « 92 % des requêtes finissent en 522 : … »
function diagnosis(s, en) {
  if (!s.top.length) return null;
  const main = s.top[0];
  const share = fmtPct(pct(main.n, s.total), en);
  const others = s.top.slice(1, 3).map(x => `${x.code} ×${x.n}`).join(", ");
  return en
    ? `${share} of requests end in <b>${main.code}</b>: ${explain(main.code, true)}.${others ? ` Also: ${others}.` : ""}`
    : `${share} des requêtes finissent en <b>${main.code}</b> : ${explain(main.code)}.${others ? ` Aussi : ${others}.` : ""}`;
}

// ---------- Connexion ----------
async function wakeCloudflareAgents(env, userId, t) {
  await env.DB.prepare("UPDATE agents SET next_run_at = ? WHERE user_id = ? AND (spec LIKE '%cloudflare%' OR spec IS NULL) AND status != 'Pause'")
    .bind(t, userId).run();
}

async function listZones(env, token) {
  const r = await cget(env, token, "/zones?per_page=50&status=active");
  return (r.result || []).map(z => ({ id: z.id, name: z.name, account: z.account && z.account.id }));
}

// POST /api/connections/cloudflare  { token }
export async function connectCloudflare(request, env, user) {
  if (!env.TOKEN_KEY) throw new HttpError(503, "La connexion Cloudflare n'est pas encore configurée côté serveur.");
  const body = await readJson(request, 4096);
  const token = String(body.token || body.key || "").trim().replace(/^Bearer\s+/i, "").replace(/^["']+|["']+$/g, "");
  if (/^[0-9a-f]{37}$/i.test(token)) throw new HttpError(400, "C'est la clé API globale, qui ouvre tout ton compte Cloudflare. Crée plutôt un jeton d'API en lecture seule.", "global_key");
  if (!TOKEN_RE.test(token)) throw new HttpError(400, "Jeton non reconnu. Colle le jeton d'API complet affiché par Cloudflare juste après sa création.", "format");

  let expires = null, zones;
  try {
    const v = await cget(env, token, "/user/tokens/verify");
    if (v.result && v.result.status && v.result.status !== "active") throw new HttpError(400, "Ce jeton Cloudflare est désactivé ou expiré.", "invalid_token");
    expires = v.result && v.result.expires_on ? Date.parse(v.result.expires_on) || null : null;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    // Les jetons de compte ne passent pas par /user/tokens/verify : la liste des domaines tranche
  }
  try { zones = await listZones(env, token); }
  catch (e) {
    if (e.status === 401 || e.code === 1000 || e.code === 6003) throw new HttpError(400, "Cloudflare refuse ce jeton : il est invalide, expiré ou a été supprimé.", "invalid_token");
    if (e.status === 403) throw new HttpError(400, "Il manque le droit « Zone · Zone · Read » dans ce jeton.", "missing_zone");
    throw new HttpError(502, "Cloudflare ne répond pas pour l'instant. Réessaie dans un instant.", "cloudflare_down");
  }
  if (!zones.length) throw new HttpError(400, "Ce jeton n'ouvre aucun domaine actif. Dans Cloudflare, ajoute tes domaines dans « Zone Resources ».", "no_zone");

  const t = now();
  const perms = ["zone"];
  try {
    await gql(env, token, ZONE_Q, { zones: [zones[0].id], since: iso(t - 10 * MIN), until: iso(t - MIN) });
    perms.push("analytics");
  } catch (e) {
    if (e.status === 403 || e.code === "gql") throw new HttpError(400, "Il manque le droit « Zone · Analytics · Read » dans ce jeton.", "missing_analytics");
    throw new HttpError(502, "Cloudflare ne répond pas pour l'instant. Réessaie dans un instant.", "cloudflare_down");
  }
  const accounts = [...new Set(zones.map(z => z.account).filter(Boolean))];
  if (accounts[0]) {
    try { await gql(env, token, WORKERS_Q, { acc: accounts[0], since: iso(t - 10 * MIN), until: iso(t - MIN) }); perms.push("workers"); } catch (_) {}
  }

  const account = zones.length === 1 ? zones[0].name : `${zones[0].name} +${zones.length - 1}`;
  const sealed = await seal(env, token);
  const scopes = JSON.stringify({ perms, zones: zones.slice(0, 30), count: zones.length, accounts: accounts.slice(0, 5), expires });
  const existing = await env.DB.prepare("SELECT id FROM connections WHERE user_id = ? AND provider = 'cloudflare'").bind(user.id).first();
  if (existing) {
    await env.DB.prepare("UPDATE connections SET account = ?, access_token = ?, scopes = ?, status = 'active', state = '{}', updated_at = ? WHERE id = ?")
      .bind(account, sealed, scopes, t, existing.id).run();
  } else {
    await env.DB.prepare(
      "INSERT INTO connections (id, user_id, provider, account, access_token, scopes, status, state, created_at, updated_at) VALUES (?, ?, 'cloudflare', ?, ?, ?, 'active', '{}', ?, ?)"
    ).bind(crypto.randomUUID(), user.id, account, sealed, scopes, t, t).run();
  }
  await wakeCloudflareAgents(env, user.id, t);
  return json({ ok: true, connection: { account, status: "active", perms, zones: zones.length, names: zones.slice(0, 10).map(z => z.name), expires } });
}

export async function disconnectCloudflare(env, user) {
  await env.DB.prepare("DELETE FROM connections WHERE user_id = ? AND provider = 'cloudflare'").bind(user.id).run();
  await wakeCloudflareAgents(env, user.id, now());
  return json({ ok: true });
}

export async function cloudflareInfo(env, userId) {
  if (!env.DB) return null;
  const c = await env.DB.prepare("SELECT account, status, scopes FROM connections WHERE user_id = ? AND provider = 'cloudflare'").bind(userId).first();
  if (!c) return null;
  let s = {};
  try { s = JSON.parse(c.scopes || "{}"); } catch (_) {}
  return { account: c.account, status: c.status, perms: s.perms || [], zones: s.count || (s.zones || []).length, names: (s.zones || []).slice(0, 10).map(z => z.name), expires: s.expires || null };
}

// ---------- Diagnostic d'une panne détectée par un agent de disponibilité ----------
// Renvoie des lignes HTML à ajouter à l'alerte, ou null si Cloudflare n'est pas connecté / ne couvre pas ce site.
export async function cfDiagnose(env, userId, url, t, en) {
  try {
    const c = await env.DB.prepare("SELECT access_token, status, scopes FROM connections WHERE user_id = ? AND provider = 'cloudflare'").bind(userId).first();
    if (!c || c.status !== "active") return null;
    const host = new URL(url).hostname.toLowerCase();
    const zones = (JSON.parse(c.scopes || "{}").zones || []);
    const zone = zones.filter(z => host === z.name || host.endsWith("." + z.name)).sort((a, b) => b.name.length - a.name.length)[0];
    if (!zone) return null;
    const token = await unseal(env, c.access_token);
    const d = await gql(env, token, HOST_Q, { zone: zone.id, host, since: iso(t - 11 * MIN), until: iso(t - MIN) });
    const z = d.viewer.zones[0];
    const s = tally(z && z.httpRequestsAdaptiveGroups);
    const L = (fr, e) => en ? e : fr;
    const head = L("<b>Diagnostic Cloudflare</b> (10 dernières minutes)", "<b>Cloudflare diagnosis</b> (last 10 minutes)");
    if (!s.total) return [`${head} : ${L(`Cloudflare n'a reçu aucune requête pour ${esc(host)}. Vérifie que le domaine pointe toujours vers Cloudflare (DNS) et que le proxy est actif.`, `Cloudflare received no requests for ${esc(host)}. Check that the domain still points to Cloudflare (DNS) and that the proxy is on.`)}`];
    if (s.rate < RATE_OFF) return [`${head} : ${L(`${s.total} requêtes, presque toutes réussies (${fmtPct(pct(s.err5, s.total), en)} d'erreurs). Le site répond à tes visiteurs : la panne peut venir d'une règle (pare-feu, bot) qui bloque Nexus, ou d'un problème réseau passager.`, `${s.total} requests, almost all successful (${fmtPct(pct(s.err5, s.total), en)} errors). The site answers your visitors: the outage may come from a rule (firewall, bot protection) blocking Nexus, or a passing network issue.`)}`];
    return [`${head} : ${L(`${s.total} requêtes, dont ${s.err5} en erreur.`, `${s.total} requests, ${s.err5} of them errors.`)} ${diagnosis(s, en)}`,
      s.origin > s.err5 / 2
        ? L("Le problème est du côté de ton serveur d'origine, pas de Cloudflare : regarde ton hébergeur en premier.", "The problem is on your origin server, not Cloudflare: check your host first.")
        : L("Les erreurs viennent de ton application : regarde ses journaux et le dernier déploiement.", "The errors come from your application: check its logs and the latest deployment.")];
  } catch (e) {
    console.error("cfDiagnose", e && e.message);
    return null;
  }
}

// ---------- Agent ----------
// Pics d'erreurs 5xx par domaine et erreurs des Workers, avec un diagnostic en clair
export async function runCloudflareAgent(env, a, spec, state, t, force, mail, en) {
  const L = (fr, e) => en ? e : fr;
  const c = await env.DB.prepare("SELECT id, access_token, status, scopes, state FROM connections WHERE user_id = ? AND provider = 'cloudflare'").bind(a.user_id).first();
  if (!c) return { status: "En attente", situation: L("Prêt · connecte Cloudflare depuis ton compte pour démarrer", "Ready · connect Cloudflare from your account to start"), ok: true, waiting: true };
  if (c.status !== "active") return { status: "Alerte", situation: L("Jeton Cloudflare refusé ou expiré · reconnecte Cloudflare depuis ton compte", "Cloudflare token rejected or expired · reconnect Cloudflare from your account"), ok: false, waiting: true };
  const token = await unseal(env, c.access_token);
  let scopes = {};
  try { scopes = JSON.parse(c.scopes || "{}"); } catch (_) {}
  try {
    return await trafficPass(env, token, scopes, c, a, spec, state, t, mail, en, L);
  } catch (e) {
    if (e instanceof CfError && (e.status === 401 || e.code === 1000)) {
      await env.DB.prepare("UPDATE connections SET status = 'expired', updated_at = ? WHERE id = ?").bind(t, c.id).run();
      return { status: "Alerte", situation: L("Jeton Cloudflare refusé ou expiré · reconnecte Cloudflare depuis ton compte", "Cloudflare token rejected or expired · reconnect Cloudflare from your account"), ok: false, waiting: true };
    }
    if (e instanceof CfError && e.status === 403) {
      return { status: "En attente", situation: L("Droit de lecture manquant dans le jeton Cloudflare (Zone, Analytics) · reconnecte Cloudflare avec un jeton complet", "Missing read permission in the Cloudflare token (Zone, Analytics) · reconnect Cloudflare with a complete token"), ok: false, waiting: true };
    }
    console.error("cloudflare", e && e.message);
    return { status: "En cours", situation: L("Cloudflare ne répond pas, nouvel essai dans 5 min", "Cloudflare isn't responding, retrying in 5 min"), ok: false, nextAt: t + 5 * MIN };
  }
}

async function trafficPass(env, token, scopes, c, a, spec, state, t, mail, en, L) {
  let zones = scopes.zones || [];
  if (spec.zone) {
    const want = String(spec.zone).toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    const z = zones.find(z => z.name === want || want.endsWith("." + z.name));
    if (!z) return { status: "En attente", situation: L(`Le jeton Cloudflare n'ouvre pas ${want} · ajoute ce domaine au jeton puis reconnecte Cloudflare`, `The Cloudflare token can't open ${want} · add this domain to the token, then reconnect Cloudflare`), ok: false, waiting: true };
    zones = [z];
  } else zones = zones.slice(0, MAX_ZONES);

  const until = t - MIN, since = until - 15 * MIN;
  const d = await gql(env, token, ZONE_Q, { zones: zones.map(z => z.id), since: iso(since), until: iso(until) });
  const byId = {};
  (d.viewer.zones || []).forEach(z => { byId[z.zoneTag] = tally(z.httpRequestsAdaptiveGroups); });

  const inc = state.inc || {};
  const starts = [], ends = [];
  let total = 0, err5 = 0, active = 0;
  for (const z of zones) {
    const s = byId[z.id] || tally([]);
    total += s.total; err5 += s.err5;
    const on = s.err5 >= MIN_ERR && s.rate >= RATE_ON;
    if (on) {
      active++;
      if (!inc[z.id]) { inc[z.id] = { since: t, name: z.name }; starts.push({ z, s }); }
    } else if (inc[z.id] && (s.rate < RATE_OFF || s.err5 < 5)) {
      ends.push({ z, s, since: inc[z.id].since }); delete inc[z.id];
    } else if (inc[z.id]) active++;
  }

  // Erreurs des Workers, si le jeton peut les lire
  const wStarts = [];
  let wErr = 0;
  if ((scopes.perms || []).includes("workers") && !spec.zone) {
    for (const acc of (scopes.accounts || []).slice(0, 2)) {
      try {
        const w = await gql(env, token, WORKERS_Q, { acc, since: iso(since), until: iso(until) });
        const rows = ((w.viewer.accounts[0] || {}).workersInvocationsAdaptive || []);
        const per = {};
        rows.forEach(r => { const n = r.dimensions.scriptName; per[n] = per[n] || { req: 0, err: 0 }; per[n].req += r.sum.requests || 0; per[n].err += r.sum.errors || 0; });
        for (const [name, v] of Object.entries(per)) {
          wErr += v.err;
          const key = "w:" + name, on = v.err >= W_MIN_ERR && v.req && v.err / v.req >= W_RATE_ON;
          if (on && !inc[key]) { inc[key] = { since: t, name }; wStarts.push({ name, ...v }); }
          else if (!on && inc[key] && (!v.req || v.err / v.req < RATE_OFF)) delete inc[key];
          if (inc[key]) active++;
        }
      } catch (e) { if (e.status === 403) break; }
    }
  }
  state.inc = inc;

  // Plusieurs agents peuvent couvrir le même domaine : un seul email par incident, tous agents confondus
  let cstate = {};
  try { cstate = JSON.parse(c.state || "{}"); } catch (_) {}
  const sent = cstate.sent || {};
  const fresh = key => !(sent[key] > t - 60 * MIN);
  const startsToSend = starts.filter(x => fresh("s:" + x.z.id));
  const wToSend = wStarts.filter(w => fresh("s:w:" + w.name));
  const endsToSend = ends.filter(x => fresh("e:" + x.z.id));

  const hhmm = ms => new Date(ms).toLocaleTimeString(en ? "en-GB" : "fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Lisbon" });
  const lines = [];
  startsToSend.forEach(({ z, s }) => lines.push(
    L(`<b>${esc(z.name)} : pic d'erreurs</b> · ${s.err5} erreurs serveur sur ${s.total} requêtes (${fmtPct(pct(s.err5, s.total), en)}) ces 15 dernières minutes.`,
      `<b>${esc(z.name)}: error spike</b> · ${s.err5} server errors out of ${s.total} requests (${fmtPct(pct(s.err5, s.total), en)}) in the last 15 minutes.`)
    + "<br>" + diagnosis(s, en)));
  wToSend.forEach(w => lines.push(
    L(`<b>Worker ${esc(w.name)} : ${w.err} erreurs</b> sur ${w.req} exécutions (${fmtPct(pct(w.err, w.req), en)}). Une exception est levée dans son code : regarde ses journaux et le dernier déploiement.`,
      `<b>Worker ${esc(w.name)}: ${w.err} errors</b> out of ${w.req} invocations (${fmtPct(pct(w.err, w.req), en)}). An exception is thrown in its code: check its logs and the latest deployment.`)));
  let alert = false;
  if (lines.length) {
    lines.unshift(L(`<b>${esc(a.name)}</b> (${a.code}) :`, `<b>${esc(a.name)}</b> (${a.code}):`));
    lines.push(L("Nexus lit Cloudflare en lecture seule : aucun réglage, DNS ou cache n'est modifié sans toi. Je te préviens quand ça redevient normal.", "Nexus reads Cloudflare read-only: no setting, DNS or cache is changed without you. I'll let you know when things are back to normal."));
    const subject = startsToSend.length ? L(`Pic d'erreurs sur ${startsToSend[0].z.name}`, `Error spike on ${startsToSend[0].z.name}`) : L(`Erreurs sur le Worker ${wToSend[0].name}`, `Errors on Worker ${wToSend[0].name}`);
    alert = await mail(subject, lines);
  } else if (endsToSend.length) {
    alert = await mail(L(`${endsToSend[0].z.name} est revenu à la normale`, `${endsToSend[0].z.name} is back to normal`), [
      L(`<b>${esc(a.name)}</b> (${a.code}) :`, `<b>${esc(a.name)}</b> (${a.code}):`),
      ...endsToSend.map(x => L(`<b>${esc(x.z.name)}</b> : erreurs revenues à ${fmtPct(pct(x.s.err5, x.s.total), en)} (incident commencé à ${hhmm(x.since)}).`, `<b>${esc(x.z.name)}</b>: errors back to ${fmtPct(pct(x.s.err5, x.s.total), en)} (incident started at ${hhmm(x.since)}).`))]);
  }

  if (alert) {
    startsToSend.forEach(x => { sent["s:" + x.z.id] = t; delete sent["e:" + x.z.id]; });
    wToSend.forEach(w => { sent["s:w:" + w.name] = t; });
    if (!lines.length) endsToSend.forEach(x => { sent["e:" + x.z.id] = t; delete sent["s:" + x.z.id]; });
  }
  if (startsToSend.length || wToSend.length || endsToSend.length) {
    Object.keys(sent).forEach(k => { if (sent[k] < t - DAY) delete sent[k]; });
    cstate.sent = sent;
    await env.DB.prepare("UPDATE connections SET state = ? WHERE id = ?").bind(JSON.stringify(cstate), c.id).run();
  }

  const n = zones.length;
  const where = spec.zone ? zones[0].name : L(`${n} domaine${n > 1 ? "s" : ""}`, `${n} domain${n !== 1 ? "s" : ""}`);
  const situation = active
    ? L(`${where} · incident en cours · ${err5} erreur${err5 > 1 ? "s" : ""} serveur sur 15 min`, `${where} · incident in progress · ${err5} server error${err5 !== 1 ? "s" : ""} in 15 min`)
    : L(`${where} · ${total} requêtes sur 15 min · ${fmtPct(pct(err5, total), en)} d'erreurs${wErr ? ` · ${wErr} erreur${wErr > 1 ? "s" : ""} Workers` : ""}`,
        `${where} · ${total} requests in 15 min · ${fmtPct(pct(err5, total), en)} errors${wErr ? ` · ${wErr} Workers error${wErr !== 1 ? "s" : ""}` : ""}`);
  return { status: active ? "Alerte" : "En cours", situation, ok: !active, alert };
}
