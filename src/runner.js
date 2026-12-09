// Exécution réelle des agents (déclencheur Cron toutes les minutes)
// Types d'agents pris en charge :
//   uptime       le site répond-il ? alerte après 2 échecs, email de retour à la normale
//   performance  temps de chargement ; alerte après 3 mesures lentes d'affilée
//   page         une page précise (connexion, paiement…) est-elle accessible ?
//   ssl          date d'expiration du certificat (journal public crt.sh)
//   report       résumé quotidien par email de tous les agents du compte
//   gmail_*      tri, urgences, brouillons et résumé de la boîte Gmail (gmail.js)
//   manual       en attente d'un outil connecté (Gmail, Stripe…)

import { now, newId, cleanKey } from "./lib.js";
import { runGmailAgent, mailSummary, prepareGmail } from "./gmail.js";
import { recordEmail } from "./costs.js";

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
const FREQ_MIN = { "5 min": 5, "15 min": 15, "Toutes les heures": 60, "2 fois par jour": 720, "Tous les jours": 1440, "Toutes les semaines": 10080 };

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
  if (has(/stripe|webhook|litige|remboursement/) && !url) return { type: "manual", needs: "Stripe" };
  if (!url) return { type: "manual", needs: "l'adresse du site (à ajouter dans Personnaliser → Contexte)" };
  if (has(/ssl|certificat|expiration|domaine/)) return { type: "ssl", url, every: 1440 };
  if (has(/chargement|performance|vitesse|lent|rapide|temps de réponse|optimis/)) return { type: "performance", url, every: every || 15 };
  if (has(/connexion|login|paiement|payment|checkout|inscription|parcours/)) return { type: "page", url, every: every || 10 };
  return { type: "uptime", url, every: every || 5 };
}

function intervalMin(spec, settings) {
  const f = settings && settings.schedule && FREQ_MIN[settings.schedule.freq];
  if (spec.type === "uptime" || spec.type === "page") return Math.max(2, Math.min(f || spec.every || 5, spec.every || 1440));
  if (spec.type && spec.type.startsWith("gmail_")) return Math.max(5, f || spec.every || 15);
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
    return { ok: false, status: 0, ms: Date.now() - t0, error: timeout ? "pas de réponse en 10 s" : "connexion impossible" };
  }
}

const host = url => { try { return new URL(url).host; } catch (_) { return url; } };
const why = r => r.status ? `erreur ${r.status}` : r.error;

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
async function sendEmail(env, to, subject, lines) {
  if (!env.RESEND_API_KEY) return false;
  const body = lines.map(l => `<p style="margin:0 0 10px;font-size:14px;line-height:1.55;color:#c9d1da">${l}</p>`).join("");
  const html = `<!doctype html><html><body style="margin:0;background:#0e1114;font-family:-apple-system,Segoe UI,Roboto,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 16px"><tr><td align="center">
  <table width="100%" style="max-width:520px;background:#14181d;border:1px solid #232a32;border-radius:16px;padding:26px">
  <tr><td style="font-size:12px;letter-spacing:.24em;font-weight:700;color:#e09f5a;padding-bottom:14px">NEXUS</td></tr>
  <tr><td style="font-size:18px;font-weight:600;color:#e8ecf0;padding-bottom:14px">${subject}</td></tr>
  <tr><td>${body}</td></tr>
  <tr><td style="padding-top:12px;font-size:12px;color:#6b7785">Envoyé par tes agents Nexus. Tu peux régler les alertes dans l'onglet Personnaliser de chaque agent.</td></tr>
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

  let state = {};
  try { state = a.state ? JSON.parse(a.state) : {}; } catch (_) {}
  const every = intervalMin(spec, settings);
  let status = "En cours", situation = "", ok = true, alert = false, latency = null, nextAt = t + every * MIN;
  let nextLabel = every >= 1440 ? "Chaque jour" : every >= 60 ? `Toutes les ${Math.round(every / 60)} h` : `Toutes les ${every} min`;
  const site = spec.url ? host(spec.url) : "";
  let showNext = spec.type !== "manual" && spec.type !== "report";

  if (spec.type === "uptime" || spec.type === "page") {
    const r = await timedFetch(spec.url, false);
    latency = r.ms;
    if (r.ok) {
      situation = `${spec.type === "page" ? "Page accessible" : "En ligne"} · ${r.ms} ms`;
      if (state.down) {
        const mins = Math.max(1, Math.round((t - state.downSince) / MIN));
        alert = await sendEmail(env, a.email, `${site} est de nouveau en ligne`, [
          `<b>${a.name}</b> (${a.code}) : ${site} répond à nouveau normalement (${r.ms} ms).`,
          `Interruption d'environ ${mins} min, depuis ${hhmm(state.downSince)}.`]);
        situation += ` · rétabli après ${mins} min`;
      }
      state = { ...state, down: false, fails: 0, downSince: null };
    } else {
      ok = false;
      state.fails = (state.fails || 0) + 1;
      status = state.fails >= 2 ? "Alerte" : "En cours";
      situation = state.fails >= 2 ? `Hors ligne · ${why(r)}` : `Échec ponctuel (${why(r)}), nouvelle vérification dans 2 min`;
      if (state.fails >= 2 && !state.down) {
        state.down = true; state.downSince = t;
        alert = await sendEmail(env, a.email, `${site} ne répond plus`, [
          `<b>${a.name}</b> (${a.code}) n'arrive pas à joindre <b>${spec.url}</b> : ${why(r)}.`,
          `Deux vérifications d'affilée ont échoué (${hhmm(t)}). Je te préviens dès que le site revient.`]);
      } else if (state.down) {
        situation = `Hors ligne depuis ${hhmm(state.downSince)} · ${why(r)}`;
      }
      nextAt = t + 2 * MIN;
    }
  } else if (spec.type === "performance") {
    const r = await timedFetch(spec.url, true);
    latency = r.ms;
    if (!r.ok) {
      ok = false; situation = `Mesure impossible · ${why(r)}`;
    } else {
      const samples = [...(state.samples || []), r.ms].slice(-12);
      const avg = Math.round(samples.reduce((s, x) => s + x, 0) / samples.length);
      state.samples = samples;
      state.slow = r.ms > SLOW_MS ? (state.slow || 0) + 1 : 0;
      situation = `Chargement ${r.ms} ms · moyenne ${avg} ms · ${Math.round(r.bytes / 1024)} Ko`;
      if (state.slow >= 3) {
        status = "Alerte"; ok = false;
        if (!state.slowAlerted) {
          state.slowAlerted = true;
          alert = await sendEmail(env, a.email, `${site} ralentit`, [
            `<b>${a.name}</b> (${a.code}) : 3 mesures d'affilée au-dessus de ${SLOW_MS / 1000} s (dernière : ${r.ms} ms).`,
            `Moyenne récente : ${avg} ms.`]);
        }
      } else if (state.slow === 0 && state.slowAlerted) {
        state.slowAlerted = false;
        alert = await sendEmail(env, a.email, `${site} est de nouveau rapide`, [`<b>${a.name}</b> (${a.code}) : temps de chargement revenu à ${r.ms} ms.`]);
      }
    }
  } else if (spec.type === "ssl") {
    const exp = await sslExpiry(spec.url);
    if (exp) {
      const days = Math.floor((exp - t) / 86400_000);
      const date = new Date(exp).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric", timeZone: TZ });
      situation = `Certificat valide jusqu'au ${date} (${days} j)`;
      if (days <= 30) {
        status = "Alerte"; ok = false;
        const step = days <= 7 ? 7 : days <= 14 ? 14 : 30;
        if (state.warned !== step) {
          state.warned = step;
          alert = await sendEmail(env, a.email, `Certificat de ${site} : ${days} jours restants`, [
            `<b>${a.name}</b> (${a.code}) : le certificat HTTPS de ${site} expire le <b>${date}</b>.`,
            `Vérifie que le renouvellement automatique est actif chez ton hébergeur.`]);
        }
      } else state.warned = null;
    } else {
      const r = await timedFetch(spec.url, false);
      ok = r.ok;
      situation = r.ok ? "HTTPS fonctionne · date d'expiration indisponible pour l'instant" : `HTTPS en échec · ${why(r)}`;
      if (!r.ok) status = "Alerte";
      nextAt = t + 6 * 60 * MIN;
    }
  } else if (spec.type === "report") {
    const time = (settings && settings.schedule && settings.schedule.time) || spec.time || "08:00";
    nextLabel = `Chaque jour à ${time}`;
    if (!force && !state.lastReport && !a.next_run_at) {
      situation = `Premier résumé prévu à ${time}`; // premier passage : on planifie sans envoyer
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
        incidents.length ? `<b>${incidents.length} alerte${incidents.length > 1 ? "s" : ""} ces dernières 24 h :</b><br>` +
          incidents.map(i => `${hhmm(i.created_at)} · ${i.code} · ${i.summary}`).join("<br>") : "<b>Aucune alerte ces dernières 24 h.</b>",
        "<b>État de tes agents :</b><br>" + team.map(g => `${g.code} ${g.name} — ${g.status} · ${g.situation}`).join("<br>")
      ];
      const mail = await mailSummary(env, a.user_id, t).catch(() => null);
      if (mail) lines.splice(1, 0, mail);
      alert = await sendEmail(env, a.email, `Ton résumé du ${new Date(t).toLocaleDateString("fr-FR", { day: "numeric", month: "long", timeZone: TZ })}`, lines);
      state.lastReport = t;
      situation = alert ? `Résumé envoyé à ${hhmm(t)} · ${incidents.length} alerte(s) sur 24 h` : "Résumé prêt mais l'email n'a pas pu partir";
      ok = alert;
    }
    nextAt = nextDaily(time, t);
  } else if (spec.type.startsWith("gmail_")) {
    const r = await runGmailAgent(env, a, spec, settings, state, t, force, sendEmail, nextDaily);
    status = r.status; situation = r.situation || ""; ok = r.ok !== false; alert = !!r.alert;
    if (r.nextAt) nextAt = r.nextAt;
    if (r.nextLabel) { nextLabel = r.nextLabel; showNext = false; }
    if (r.waiting) { nextLabel = "Après connexion Gmail"; nextAt = t + 6 * 60 * MIN; showNext = false; }
  } else {
    status = "En attente";
    situation = `Prêt, en attente de ${spec.needs || "un outil connecté"}`;
    nextLabel = "Après connexion";
    nextAt = t + 6 * 60 * MIN;
  }

  if (showNext) nextLabel += ` · prochain ${hhmm(nextAt)}`;

  await env.DB.batch([
    env.DB.prepare(
      "UPDATE agents SET status = ?, situation = ?, last_activity = ?, next_run = ?, next_run_at = ?, spec = ?, state = ?, updated_at = ? WHERE id = ?"
    ).bind(status, situation.slice(0, 300), t, nextLabel, nextAt, JSON.stringify(spec), JSON.stringify(state), t, a.id),
    env.DB.prepare("INSERT INTO agent_runs (id, agent_id, user_id, ok, alert, summary, latency_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(newId(), a.id, a.user_id, ok ? 1 : 0, alert ? 1 : 0, situation.slice(0, 300), latency, t)
  ]);
  if (alert) await recordEmail(env, a.user_id, a.id);
  return { code: a.code, type: spec.type, status, situation, next: nextLabel };
}

const AGENT_SELECT = `SELECT a.*, u.email, m.name AS mission_name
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
