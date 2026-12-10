// Exécution réelle des agents (déclencheur Cron toutes les minutes)
// Types d'agents pris en charge :
//   uptime       le site répond-il ? alerte après 2 échecs, email de retour à la normale
//   performance  temps de chargement ; alerte après 3 mesures lentes d'affilée
//   page         une page précise (connexion, paiement…) est-elle accessible ?
//   ssl          date d'expiration du certificat (journal public crt.sh)
//   report       résumé quotidien par email de tous les agents du compte
//   gmail_*      tri, urgences, brouillons et résumé de la boîte Gmail (gmail.js)
//   stripe       paiements échoués et litiges (clé Stripe restreinte, lecture seule — stripe.js)
//   stripe_webhooks  webhooks Stripe désactivés ou livraisons en échec
//   github       builds en échec, nouvelles issues « bug » (jeton GitHub fine-grained, lecture seule — github.js)
//   cloudflare   pics d'erreurs 5xx et erreurs des Workers, avec diagnostic (jeton Cloudflare, lecture seule — cloudflare.js)
//   browser      tâche web à la demande, pilotée par Claude dans un vrai navigateur (browser.js)
//   manual       en attente d'un outil connecté

import { now, newId, cleanKey } from "./lib.js";
import { runGmailAgent, mailSummary, prepareGmail } from "./gmail.js";
import { recordEmail } from "./costs.js";
import { runStripeAgent } from "./stripe.js";
import { runGithubAgent } from "./github.js";
import { runCloudflareAgent, cfDiagnose } from "./cloudflare.js";

const TZ = "Europe/Lisbon";
const MAX_PER_TICK = 40;
const FETCH_TIMEOUT = 10_000;
const SLOW_MS = 3000;
const MIN = 60_000;

// ---------- Heure locale ----------
function tzOffsetMs(ms, tz = TZ) {
  const p = {};
  new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}
export const hhmm = ms => new Date(ms).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: TZ });
const dayTime = ms => new Date(ms).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: TZ }).replace(",", "");

function nextDaily(time, from) {
  const [h, m] = (time || "08:00").split(":").map(n => parseInt(n, 10) || 0);
  const local = new Date(from + tzOffsetMs(from));
  for (let add = 0; add < 3; add++) {
    const guess = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + add, h, m);
    const t = guess - tzOffsetMs(guess);
    if (t > from + 30_000) return t;
  }
  return from + 86400_000;
}

// ---------- Ce que fait un agent ----------
export const FREQ_MIN = { "2 min": 2, "5 min": 5, "10 min": 10, "15 min": 15, "30 min": 30, "Toutes les heures": 60, "2 fois par jour": 720, "Tous les jours": 1440, "Toutes les semaines": 10080 };

function findUrl(...texts) {
  for (const t of texts) {
    if (!t) continue;
    const m = String(t).match(/https?:\/\/[^\s"'<>)]+/i);
    if (m) return m[0].replace(/[.,;]+$/, "");
    const d = String(t).match(/\b((?:[a-z0-9-]+\.)+(?:app|com|io|dev|net|org|fr|co|ai|uk|be|ch|ca|de|es|pt|ma|dz|tn|eu|xyz|site|online|store|shop|tech|cloud))\b(\/[^\s"'<>)]*)?/i);
    if (d) return "https://" + d[1].toLowerCase() + (d[2] || "");
  }
  return null;
}

export function inferSpec(agent, missionName) {
  const text = `${agent.name} ${agent.mission}`.toLowerCase();
  let settings = null;
  try { settings = agent.settings ? JSON.parse(agent.settings) : null; } catch (_) {}
  const refs = settings && settings.context ? settings.context.refs : "";
  const url = findUrl(refs, agent.mission, agent.name, missionName, agent.project);
  const every = (() => {
    const m = text.match(/toutes les (\d+)\s*min/);
    if (m) return Math.max(2, parseInt(m[1], 10));
    if (/toutes les minutes|chaque minute|en continu/.test(text)) return 2;
    if (/chaque heure|toutes les heures|horaire/.test(text)) return 60;
    if (/chaque jour|quotidien|chaque matin|par jour/.test(text)) return 1440;
    return null;
  })();
  const has = re => re.test(text);

  // Agents qui lisent la boîte mail (et non ceux qui préviennent « par email »)
  if (has(/boîte de réception|boîte mail|inbox|gmail|courriel|e-?mails? reçus?|nouvel e-?mail|e-?mails? urgents|réponses? aux e-?mails|brouillons? de réponse|trie[rs]? .*e-?mails|classe .*e-?mail/)) {
    if (has(/brouillon|rédige|prépare .*répon|réponses? aux/)) return { type: "gmail_drafts", every: Math.max(5, every || 15) };
    if (has(/urgent|urgence|critique/)) return { type: "gmail_urgent", every: Math.max(5, Math.min(every || 5, 15)) };
    if (has(/résum|digest|bilan|chaque matin|quotidien/)) return { type: "gmail_digest", time: (settings && settings.schedule && settings.schedule.time) || "08:00" };
    return { type: "gmail_triage", every: Math.max(5, every || 15) };
  }
  if (has(/résum|rapport|brief|bilan/)) return { type: "report", time: (settings && settings.schedule && settings.schedule.time) || "08:00" };
  if (has(/stripe|webhook|litiges?\b|dispute|chargeback|remboursement|paiements? échoués?|failed payments?/))
    return has(/webhook/) ? { type: "stripe_webhooks", every: every || 60 } : { type: "stripe", every: every || 15 };
  if (has(/cloudflare|erreurs? 5\d\d|\b5xx\b|erreurs? serveur|server errors?|\bcdn\b|serveur d'origine|origin server|workers? cloudflare/)) {
    const src = `${refs || ""} ${agent.mission} ${agent.name}`;
    const m = src.match(/(?:domaine|domain|zone)\s*:?\s*([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i);
    return { type: "cloudflare", every: Math.max(5, every || 10), ...(m ? { zone: m[1].toLowerCase() } : {}) };
  }
  if (has(/github|dépôts?\b|\brepos?\b|repositor|commits?\b|pull requests?|\bci\b|workflows?\b|\bbuilds?\b|chasseur de bugs|bug hunter|au code|code source|source code/)) {
    const src = `${refs || ""} ${agent.mission} ${agent.name}`;
    const m = src.match(/github\.com\/([\w.-]+\/[\w.-]+)/i) || src.match(/(?:dépôt|repo(?:sitory)?)\s*:?\s*([\w.-]+\/[\w.-]+)/i);
    return { type: "github", every: Math.max(5, every || 15), ...(m ? { repo: m[1].replace(/\.git$/, "") } : {}) };
  }
  if (!url) return { type: "manual", needs: "l'adresse du site (à ajouter dans Personnaliser → Contexte)" };
  if (has(/ssl|certificat|expiration|domaine/)) return { type: "ssl", url, every: 1440 };
  if (has(/chargement|performance|vitesse|lent|rapide|temps de réponse|optimis/)) return { type: "performance", url, every: every || 15 };
  if (has(/connexion|login|paiement|payment|checkout|inscription|parcours/)) return { type: "page", url, every: every || 10 };
  return { type: "uptime", url, every: every || 5 };
}

export function intervalMin(spec, settings) {
  const f = settings && settings.schedule && FREQ_MIN[settings.schedule.freq];
  // Réglage enregistré depuis la fiche qui affiche le vrai planning (v2) : il est appliqué tel quel
  if (f && settings.schedule.v === 2 && spec.type !== "report" && spec.type !== "gmail_digest") return Math.max(spec.type && (spec.type.startsWith("gmail_") || spec.type.startsWith("stripe") || spec.type === "github" || spec.type === "cloudflare") ? 5 : 2, f);
  if (spec.type === "uptime" || spec.type === "page") return Math.max(2, Math.min(f || spec.every || 5, spec.every || 1440));
  if (spec.type && spec.type.startsWith("gmail_")) return Math.max(5, f || spec.every || 15);
  if (spec.type && (spec.type.startsWith("stripe") || spec.type === "github" || spec.type === "cloudflare")) return Math.max(5, f || spec.every || 15);
  return f || spec.every || 15;
}

// ---------- Vérifications ----------
async function timedFetch(url, readBody) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: { "user-agent": "NexusMonitor/1.0 (+https://nexus.oncontrol.app)" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
      cf: { cacheTtl: 0 }
    });
    let bytes = 0;
    if (readBody) bytes = (await res.arrayBuffer()).byteLength; else await res.body?.cancel();
    return { ok: res.status < 400, status: res.status, ms: Date.now() - t0, bytes };
  } catch (e) {
    const timeout = e && (e.name === "TimeoutError" || e.name === "AbortError");
    return { ok: false, status: 0, ms: Date.now() - t0, error: timeout ? "timeout" : "conn" };
  }
}

const host = url => { try { return new URL(url).host; } catch (_) { return url; } };
const why = (r, en) => r.status ? `${en ? "error" : "erreur"} ${r.status}`
  : r.error === "timeout" ? (en ? "no response within 10 s" : "pas de réponse en 10 s") : (en ? "connection failed" : "connexion impossible");

async function sslExpiry(url) {
  const h = host(url);
  try {
    const res = await fetch(`https://crt.sh/?q=${encodeURIComponent(h)}&output=json&exclude=expired`, { signal: AbortSignal.timeout(15_000), cf: { cacheTtl: 3600 } });
    if (!res.ok) return null;
    const list = await res.json();
    const t = list
      .filter(c => String(c.name_value || "").split("\n").some(n => n === h || (n.startsWith("*.") && h.endsWith(n.slice(1)))))
      .map(c => Date.parse(c.not_after + "Z"))
      .filter(Boolean);
    return t.length ? Math.max(...t) : null;
  } catch (_) { return null; }
}

// ---------- Emails ----------
export async function sendEmail(env, to, subject, lines, en = false) {
  if (!env.RESEND_API_KEY) return false;
  const body = lines.map(l => l.startsWith("<table") ? l : `<p style="margin:0 0 10px;font-size:14px;line-height:1.55;color:#c9d1da">${l}</p>`).join("");
  const html = `<!doctype html><html><body style="margin:0;background:#0e1114;font-family:-apple-system,Segoe UI,Roboto,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 16px"><tr><td align="center">
  <table width="100%" style="max-width:520px;background:#14181d;border:1px solid #232a32;border-radius:16px;padding:26px">
  <tr><td style="font-size:12px;letter-spacing:.24em;font-weight:700;color:#e09f5a;padding-bottom:14px">NEXUS</td></tr>
  <tr><td style="font-size:18px;font-weight:600;color:#e8ecf0;padding-bottom:14px">${subject}</td></tr>
  <tr><td>${body}</td></tr>
  <tr><td style="padding-top:12px;font-size:12px;color:#6b7785">${en ? "Sent by your Nexus agents. You can adjust alerts in each agent's Customize tab." : "Envoyé par tes agents Nexus. Tu peux régler les alertes dans l'onglet Personnaliser de chaque agent."}</td></tr>
  </table></td></tr></table></body></html>`;
  try {
    const res = await fetch((env.RESEND_BASE_URL || "https://api.resend.com") + "/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${cleanKey(env.RESEND_API_KEY)}`, "content-type": "application/json" },
      body: JSON.stringify({ from: env.EMAIL_FROM || "Nexus <connexion@oncontrol.app>", to: [to], subject: "Nexus · " + subject, html, text: lines.join("\n\n").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"') })
    });
    if (!res.ok) console.error("alert email", res.status, (await res.text()).slice(0, 200));
    return res.ok;
  } catch (e) { console.error("alert email", e.message); return false; }
}

// Après un changement de réglages : la ligne « Toutes les … · prochain … » suit tout de suite le nouveau planning
export async function refreshSchedule(env, agentId) {
  const a = await env.DB.prepare(`SELECT a.*, u.lang, m.name AS mission_name FROM agents a JOIN users u ON u.id = a.user_id LEFT JOIN missions m ON m.id = a.mission_id WHERE a.id = ?`).bind(agentId).first();
  if (!a || a.status === "Pause") return;
  let settings = null, spec = null;
  try { settings = a.settings ? JSON.parse(a.settings) : null; } catch (_) {}
  try { spec = a.spec ? JSON.parse(a.spec) : null; } catch (_) {}
  if (!spec || spec.type === "manual" || spec.type === "gmail") spec = inferSpec(a, a.mission_name);
  if (spec.type === "browser" || spec.type === "manual" || spec.type === "ssl" || spec.type === "gmail_digest") return;
  const en = a.lang === "en", L = (fr, e) => en ? e : fr;
  const t = now(), nextAt = Math.ceil((t + 1000) / MIN) * MIN; // le moteur passe chaque minute
  let label;
  if (spec.type === "report") {
    const time = (settings && settings.schedule && settings.schedule.time) || spec.time || "08:00";
    label = L(`Chaque jour à ${time}`, `Every day at ${time}`);
  } else {
    const every = intervalMin(spec, settings);
    label = (every >= 1440 ? L("Chaque jour", "Every day") : every === 60 ? L("Toutes les heures", "Every hour") : every >= 60 ? L(`Toutes les ${Math.round(every / 60)} h`, `Every ${Math.round(every / 60)} h`) : L(`Toutes les ${every} min`, `Every ${every} min`))
      + L(` · prochain ${hhmm(nextAt)}`, ` · next ${hhmm(nextAt)}`);
  }
  await env.DB.prepare("UPDATE agents SET next_run = ?, updated_at = ? WHERE id = ? AND status != 'Pause'").bind(label, t, a.id).run();
}

// ---------- Un passage d'agent ----------
export async function runAgent(env, a, t = now(), force = false) {
  let settings = null;
  try { settings = a.settings ? JSON.parse(a.settings) : null; } catch (_) {}
  let spec = null;
  try { spec = a.spec ? JSON.parse(a.spec) : null; } catch (_) {}
  // Si l'utilisateur a ajouté un lien dans Personnaliser, il devient la cible
  const refUrl = settings && settings.context && findUrl(settings.context.refs);
  if (!spec || spec.type === "manual" || spec.type === "gmail") spec = inferSpec(a, a.mission_name);
  if (refUrl && spec.url && spec.type !== "report" && spec.type !== "manual") spec.url = refUrl;
  // Agent navigateur : il ne tourne qu'à la demande (discussion ou « Lancer maintenant »)
  if (spec.type === "browser") {
    await env.DB.prepare("UPDATE agents SET next_run_at = ?, next_run = ?, updated_at = ? WHERE id = ?")
      .bind(t + 365 * 86400_000, a.lang === "en" ? "On demand" : "À la demande", t, a.id).run();
    return { code: a.code, type: "browser", status: a.status, situation: a.situation, next: a.lang === "en" ? "On demand" : "À la demande" };
  }

  const en = a.lang === "en", L = (fr, e) => en ? e : fr;
  const mail = (subject, lines) => sendEmail(env, a.email, subject, lines, en);
  const dateFmt = (x, opt) => new Date(x).toLocaleDateString(en ? "en-GB" : "fr-FR", { ...opt, timeZone: TZ });
  let state = {};
  try { state = a.state ? JSON.parse(a.state) : {}; } catch (_) {}
  const every = intervalMin(spec, settings);
  let status = "En cours", situation = "", ok = true, alert = false, latency = null, nextAt = t + every * MIN;
  let nextLabel = every >= 1440 ? L("Chaque jour", "Every day") : every === 60 ? L("Toutes les heures", "Every hour") : every >= 60 ? L(`Toutes les ${Math.round(every / 60)} h`, `Every ${Math.round(every / 60)} h`) : L(`Toutes les ${every} min`, `Every ${every} min`);
  const site = spec.url ? host(spec.url) : "";
  let showNext = spec.type !== "manual" && spec.type !== "report";

  if (spec.type === "uptime" || spec.type === "page") {
    const r = await timedFetch(spec.url, false);
    latency = r.ms;
    if (r.ok) {
      situation = `${spec.type === "page" ? L("Page accessible", "Page reachable") : L("En ligne", "Online")} · ${r.ms} ms`;
      if (state.down) {
        const mins = Math.max(1, Math.round((t - state.downSince) / MIN));
        alert = await mail(L(`${site} est de nouveau en ligne`, `${site} is back online`), [
          L(`<b>${a.name}</b> (${a.code}) : ${site} répond à nouveau normalement (${r.ms} ms).`, `<b>${a.name}</b> (${a.code}): ${site} is responding normally again (${r.ms} ms).`),
          L(`Interruption d'environ ${mins} min, depuis ${hhmm(state.downSince)}.`, `Outage of about ${mins} min, since ${hhmm(state.downSince)}.`)]);
        situation += L(` · rétabli après ${mins} min`, ` · back after ${mins} min`);
      }
      state = { ...state, down: false, fails: 0, downSince: null };
    } else {
      ok = false;
      state.fails = (state.fails || 0) + 1;
      status = state.fails >= 2 ? "Alerte" : "En cours";
      situation = state.fails >= 2 ? L(`Hors ligne · ${why(r)}`, `Offline · ${why(r, true)}`) : L(`Échec ponctuel (${why(r)}), nouvelle vérification dans 2 min`, `One-off failure (${why(r, true)}), checking again in 2 min`);
      if (state.fails >= 2 && !state.down) {
        state.down = true; state.downSince = t;
        alert = await mail(L(`${site} ne répond plus`, `${site} is not responding`), [
          L(`<b>${a.name}</b> (${a.code}) n'arrive pas à joindre <b>${spec.url}</b> : ${why(r)}.`, `<b>${a.name}</b> (${a.code}) can't reach <b>${spec.url}</b>: ${why(r, true)}.`),
          L(`Deux vérifications d'affilée ont échoué (${hhmm(t)}). Je te préviens dès que le site revient.`, `Two checks in a row failed (${hhmm(t)}). I'll let you know as soon as the site is back.`),
          ...((await cfDiagnose(env, a.user_id, spec.url, t, en)) || [])]);
      } else if (state.down) {
        situation = L(`Hors ligne depuis ${hhmm(state.downSince)} · ${why(r)}`, `Offline since ${hhmm(state.downSince)} · ${why(r, true)}`);
      }
      nextAt = t + 2 * MIN;
    }
  } else if (spec.type === "performance") {
    const r = await timedFetch(spec.url, true);
    latency = r.ms;
    if (!r.ok) {
      ok = false; situation = L(`Mesure impossible · ${why(r)}`, `Measurement failed · ${why(r, true)}`);
    } else {
      const samples = [...(state.samples || []), r.ms].slice(-12);
      const avg = Math.round(samples.reduce((s, x) => s + x, 0) / samples.length);
      state.samples = samples;
      state.slow = r.ms > SLOW_MS ? (state.slow || 0) + 1 : 0;
      situation = L(`Chargement ${r.ms} ms · moyenne ${avg} ms · ${Math.round(r.bytes / 1024)} Ko`, `Load ${r.ms} ms · average ${avg} ms · ${Math.round(r.bytes / 1024)} KB`);
      if (state.slow >= 3) {
        status = "Alerte"; ok = false;
        if (!state.slowAlerted) {
          state.slowAlerted = true;
          alert = await mail(L(`${site} ralentit`, `${site} is slowing down`), [
            L(`<b>${a.name}</b> (${a.code}) : 3 mesures d'affilée au-dessus de ${SLOW_MS / 1000} s (dernière : ${r.ms} ms).`, `<b>${a.name}</b> (${a.code}): 3 measurements in a row above ${SLOW_MS / 1000} s (latest: ${r.ms} ms).`),
            L(`Moyenne récente : ${avg} ms.`, `Recent average: ${avg} ms.`)]);
        }
      } else if (state.slow === 0 && state.slowAlerted) {
        state.slowAlerted = false;
        alert = await mail(L(`${site} est de nouveau rapide`, `${site} is fast again`), [L(`<b>${a.name}</b> (${a.code}) : temps de chargement revenu à ${r.ms} ms.`, `<b>${a.name}</b> (${a.code}): load time back to ${r.ms} ms.`)]);
      }
    }
  } else if (spec.type === "ssl") {
    const exp = await sslExpiry(spec.url);
    if (exp) {
      const days = Math.floor((exp - t) / 86400_000);
      const date = dateFmt(exp, { day: "numeric", month: "long", year: "numeric" });
      situation = L(`Certificat valide jusqu'au ${date} (${days} j)`, `Certificate valid until ${date} (${days} d)`);
      if (days <= 30) {
        status = "Alerte"; ok = false;
        const step = days <= 7 ? 7 : days <= 14 ? 14 : 30;
        if (state.warned !== step) {
          state.warned = step;
          alert = await mail(L(`Certificat de ${site} : ${days} jours restants`, `${site} certificate: ${days} days left`), [
            L(`<b>${a.name}</b> (${a.code}) : le certificat HTTPS de ${site} expire le <b>${date}</b>.`, `<b>${a.name}</b> (${a.code}): the HTTPS certificate of ${site} expires on <b>${date}</b>.`),
            L(`Vérifie que le renouvellement automatique est actif chez ton hébergeur.`, `Check that automatic renewal is enabled at your host.`)]);
        }
      } else state.warned = null;
    } else {
      const r = await timedFetch(spec.url, false);
      ok = r.ok;
      situation = r.ok ? L("HTTPS fonctionne · date d'expiration indisponible pour l'instant", "HTTPS works · expiry date unavailable for now") : L(`HTTPS en échec · ${why(r)}`, `HTTPS failing · ${why(r, true)}`);
      if (!r.ok) status = "Alerte";
      nextAt = t + 6 * 60 * MIN;
    }
  } else if (spec.type === "report") {
    const time = (settings && settings.schedule && settings.schedule.time) || spec.time || "08:00";
    nextLabel = L(`Chaque jour à ${time}`, `Every day at ${time}`);
    if (!force && !state.lastReport && !a.next_run_at) {
      situation = L(`Premier résumé prévu à ${time}`, `First summary scheduled at ${time}`); // premier passage : on planifie sans envoyer
    } else if (!force && state.lastReport && t - state.lastReport < 20 * 60 * MIN) {
      situation = a.situation; // pas encore l'heure
    } else {
      const team = (await env.DB.prepare(
        "SELECT code, name, status, situation FROM agents WHERE user_id = ? AND id != ? ORDER BY created_at"
      ).bind(a.user_id, a.id).all()).results;
      const incidents = (await env.DB.prepare(
        `SELECT r.summary, r.created_at, g.code FROM agent_runs r JOIN agents g ON g.id = r.agent_id
         WHERE r.user_id = ? AND r.alert = 1 AND r.created_at > ? ORDER BY r.created_at`
      ).bind(a.user_id, t - 86400_000).all()).results;
      const lines = [
        incidents.length ? L(`<b>${incidents.length} alerte${incidents.length > 1 ? "s" : ""} ces dernières 24 h :</b><br>`, `<b>${incidents.length} alert${incidents.length > 1 ? "s" : ""} in the last 24 h:</b><br>`) +
          incidents.map(i => `${hhmm(i.created_at)} · ${i.code} · ${i.summary}`).join("<br>") : L("<b>Aucune alerte ces dernières 24 h.</b>", "<b>No alerts in the last 24 h.</b>"),
        L("<b>État de tes agents :</b><br>", "<b>Your agents' status:</b><br>") + team.map(g => `${g.code} ${g.name} — ${en ? (STATUS_EN[g.status] || g.status) : g.status} · ${g.situation}`).join("<br>")
      ];
      const inbox = await mailSummary(env, a.user_id, t, en).catch(() => null);
      if (inbox) lines.splice(1, 0, inbox);
      alert = await mail(L(`Ton résumé du ${dateFmt(t, { day: "numeric", month: "long" })}`, `Your summary for ${dateFmt(t, { day: "numeric", month: "long" })}`), lines);
      state.lastReport = t;
      situation = alert ? L(`Résumé envoyé à ${hhmm(t)} · ${incidents.length} alerte(s) sur 24 h`, `Summary sent at ${hhmm(t)} · ${incidents.length} alert(s) in 24 h`) : L("Résumé prêt mais l'email n'a pas pu partir", "Summary ready but the email couldn't be sent");
      ok = alert;
    }
    nextAt = nextDaily(time, t);
  } else if (spec.type.startsWith("gmail_")) {
    const r = await runGmailAgent(env, a, spec, settings, state, t, force, (e, to, subj, lines) => sendEmail(e, to, subj, lines, en), nextDaily);
    status = r.status; situation = r.situation || ""; ok = r.ok !== false; alert = !!r.alert;
    if (r.nextAt) nextAt = r.nextAt;
    if (r.nextLabel) { nextLabel = r.nextLabel; showNext = false; }
    if (r.waiting) { nextLabel = L("Après connexion Gmail", "After connecting Gmail"); nextAt = t + 6 * 60 * MIN; showNext = false; }
  } else if (spec.type === "github") {
    const r = await runGithubAgent(env, a, spec, state, t, force, mail, en);
    status = r.status; situation = r.situation || ""; ok = r.ok !== false; alert = !!r.alert;
    if (r.nextAt) nextAt = r.nextAt;
    if (r.waiting) { nextLabel = L("Après connexion GitHub", "After connecting GitHub"); nextAt = t + 6 * 60 * MIN; showNext = false; }
  } else if (spec.type === "cloudflare") {
    const r = await runCloudflareAgent(env, a, spec, state, t, force, mail, en);
    status = r.status; situation = r.situation || ""; ok = r.ok !== false; alert = !!r.alert;
    if (r.nextAt) nextAt = r.nextAt;
    if (r.waiting) { nextLabel = L("Après connexion Cloudflare", "After connecting Cloudflare"); nextAt = t + 6 * 60 * MIN; showNext = false; }
  } else if (spec.type === "stripe" || spec.type === "stripe_webhooks") {
    const r = await runStripeAgent(env, a, spec, state, t, force, mail, en);
    status = r.status; situation = r.situation || ""; ok = r.ok !== false; alert = !!r.alert;
    if (r.nextAt) nextAt = r.nextAt;
    if (r.waiting) { nextLabel = L("Après connexion Stripe", "After connecting Stripe"); nextAt = t + 6 * 60 * MIN; showNext = false; }
  } else {
    status = "En attente";
    situation = L(`Prêt, en attente de ${spec.needs || "un outil connecté"}`, `Ready, waiting for ${NEEDS_EN[spec.needs] || spec.needs || "a connected tool"}`);
    nextLabel = L("Après connexion", "After connecting");
    nextAt = t + 6 * 60 * MIN;
  }

  if (showNext) nextLabel += L(` · prochain ${hhmm(nextAt)}`, ` · next ${hhmm(nextAt)}`);

  await env.DB.batch([
    env.DB.prepare(
      // Un agent mis en pause ou supprimé pendant son passage garde son état
      "UPDATE agents SET status = ?, situation = ?, last_activity = ?, next_run = ?, next_run_at = ?, spec = ?, state = ?, updated_at = ? WHERE id = ? AND status != 'Pause'"
    ).bind(status, situation.slice(0, 300), t, nextLabel, nextAt, JSON.stringify(spec), JSON.stringify(state), t, a.id),
    env.DB.prepare("INSERT INTO agent_runs (id, agent_id, user_id, ok, alert, summary, latency_ms, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM agents WHERE id = ?)")
      .bind(newId(), a.id, a.user_id, ok ? 1 : 0, alert ? 1 : 0, situation.slice(0, 300), latency, t, a.id)
  ]);
  if (alert) await recordEmail(env, a.user_id, a.id);
  return { code: a.code, type: spec.type, status, situation, next: nextLabel };
}

const STATUS_EN = { "En cours": "Running", "Alerte": "Alert", "En attente": "Waiting", "Pause": "Paused", "Terminé": "Done" };
const NEEDS_EN = { "l'adresse du site (à ajouter dans Personnaliser → Contexte)": "the site address (add it in Customize → Context)" };
const AGENT_SELECT = `SELECT a.*, u.email, u.lang, m.name AS mission_name
  FROM agents a JOIN users u ON u.id = a.user_id LEFT JOIN missions m ON m.id = a.mission_id`;

// Déclencheur Cron : exécute les agents dont le passage est dû
export async function runDue(env, t = now()) {
  if (!env.DB) return [];
  const due = (await env.DB.prepare(
    `${AGENT_SELECT} WHERE a.status != 'Pause' AND (a.next_run_at IS NULL OR a.next_run_at <= ?) ORDER BY a.next_run_at LIMIT ?`
  ).bind(t, MAX_PER_TICK).all()).results;
  const mailUsers = [...new Set(due.filter(a => !a.spec || /gmail/i.test(a.spec)).map(a => a.user_id))];
  if (mailUsers.length) await prepareGmail(env, mailUsers, t);
  const results = await Promise.allSettled(due.map(a => runAgent(env, a, t)));
  results.forEach((r, i) => { if (r.status === "rejected") console.error("agent", due[i].code, r.reason && r.reason.message); });
  // Ménage : historique de plus de 14 jours
  if (new Date(t).getUTCMinutes() === 0) await env.DB.prepare("DELETE FROM agent_runs WHERE created_at < ?").bind(t - 14 * 86400_000).run();
  return results.map(r => r.value).filter(Boolean);
}

// « Lancer maintenant » depuis la carte
export async function runOne(env, userId, code) {
  const a = await env.DB.prepare(`${AGENT_SELECT} WHERE a.user_id = ? AND a.code = ?`).bind(userId, code).first();
  if (!a) return null;
  if (a.status === "Pause") return { paused: true };
  if (!a.spec || /gmail/i.test(a.spec)) await prepareGmail(env, [userId], now());
  return runAgent(env, a, now(), true);
}

// Historique récent d'un agent
export async function recentRuns(env, userId, code) {
  return (await env.DB.prepare(
    `SELECT r.ok, r.alert, r.summary, r.latency_ms, r.created_at FROM agent_runs r JOIN agents a ON a.id = r.agent_id
     WHERE a.user_id = ? AND a.code = ? ORDER BY r.created_at DESC LIMIT 20`
  ).bind(userId, code).all()).results.map(r => ({ ...r, at: dayTime(r.created_at) }));
}
