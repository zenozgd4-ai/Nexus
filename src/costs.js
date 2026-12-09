// Orchestration des modèles et mesure réelle des coûts
//
// Chaque tâche a son modèle : le moins cher qui fait bien le travail.
//   classify  → Haiku 5.5  (tri des emails : court, répétitif, gros volume)
//   draft     → Sonnet 5.5 (rédaction d'une réponse qu'un humain va relire)
//   chat      → Sonnet 5.5 (conversation avec Nexus, propositions d'équipes)
// Si un modèle rapide échoue, on repasse automatiquement sur le modèle principal.
//
// Chaque appel Claude, email envoyé et passage d'agent est enregistré dans usage_events
// avec son coût calculé à partir de la grille ci-dessous (en micro-dollars).

import { now, newId } from "./lib.js";

// Prix publics par million de tokens (USD), vérifiés en décembre 2026
export const MODEL_PRICES = {
  "claude-haiku-5-5":  { label: "Haiku 5.5",  in: 0.10, out: 0.50, cacheRead: 0.01, cacheWrite: 0.125, longAt: 100_000, longIn: 0.50, longOut: 2.50, longCacheRead: 0.05, longCacheWrite: 0.625 },
  "claude-sonnet-5-5": { label: "Sonnet 5.5", in: 2.00, out: 10.00, cacheRead: 0.20, cacheWrite: 2.50 }
};

// Coûts hors IA (USD), utilisés pour les passages et les emails
export const INFRA_PRICES = {
  workerRequest: 0.30 / 1e6,        // Workers Paid : 0,30 $ par million de requêtes au-delà de l'inclus
  email: 0.90 / 1000,               // Resend : 0,90 $ par 1 000 emails au-delà de l'inclus
  agentRun: 2.1e-6,                 // un passage : ~2 lignes D1 écrites (1 $ / million) + quelques ms de CPU
  workersPlan: 5,                   // Workers Paid, par mois
  resendPro: 20                     // Resend Pro (50 000 emails / mois), par mois
};

const TASK_DEFAULTS = { classify: "claude-haiku-5-5", draft: "claude-sonnet-5-5", chat: "claude-sonnet-5-5" };

export function modelFor(env, task) {
  if (task === "classify") return env.MODEL_FAST || TASK_DEFAULTS.classify;
  if (task === "draft") return env.MODEL_WRITE || env.NEXUS_MODEL || TASK_DEFAULTS.draft;
  return env.NEXUS_MODEL || TASK_DEFAULTS.chat;
}
export const fallbackModel = env => env.NEXUS_MODEL || TASK_DEFAULTS.chat;
export const modelLabel = m => (MODEL_PRICES[m] && MODEL_PRICES[m].label) || m;

// Coût d'un appel à partir du bloc usage renvoyé par l'API (micro-dollars)
export function tokenCostMicros(model, u = {}) {
  const p = MODEL_PRICES[model] || MODEL_PRICES["claude-sonnet-5-5"];
  const inTok = u.input_tokens || 0, outTok = u.output_tokens || 0;
  const cr = u.cache_read_input_tokens || 0, cw = u.cache_creation_input_tokens || 0;
  const long = p.longAt && inTok + cr + cw > p.longAt;
  const r = k => (long && p["long" + k[0].toUpperCase() + k.slice(1)]) || p[k];
  const usd = (inTok * r("in") + outTok * r("out") + cr * r("cacheRead") + cw * r("cacheWrite")) / 1e6;
  return Math.round(usd * 1e6);
}

// Enregistre un événement de coût (ne bloque jamais le travail de l'agent)
export async function recordUsage(env, ev) {
  if (!env.DB || !ev.user_id) return;
  try {
    const u = ev.usage || {};
    const cost = ev.cost_micros != null ? ev.cost_micros : ev.model ? tokenCostMicros(ev.model, u) : 0;
    await env.DB.prepare(
      `INSERT INTO usage_events (id, user_id, agent_id, kind, model, input_tokens, output_tokens, cache_read, cache_write, units, cost_micros, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(newId(), ev.user_id, ev.agent_id || null, ev.kind, ev.model || null,
      u.input_tokens || 0, u.output_tokens || 0, u.cache_read_input_tokens || 0, u.cache_creation_input_tokens || 0,
      ev.units || 1, cost, ev.at || now()).run();
  } catch (e) { console.error("usage", e.message); }
}

export const recordEmail = (env, userId, agentId, kind = "email") =>
  recordUsage(env, { user_id: userId, agent_id: agentId, kind, cost_micros: Math.round(INFRA_PRICES.email * 1e6) });

// ---------- Rapport pour la page Coûts ----------
const DAY = 86400_000;
const TZ = "Europe/Lisbon";
const dayKey = ms => new Date(ms).toLocaleDateString("fr-CA", { timeZone: TZ }); // AAAA-MM-JJ

// Estimations de départ tant qu'il n'y a pas assez de mesures (USD par unité)
const UNIT_FALLBACK = { classify: 0.00005, draft: 0.006, chat: 0.012, email: INFRA_PRICES.email, run: INFRA_PRICES.agentRun };

// Réservé aux administrateurs (ADMIN_EMAILS) : marges et coûts internes de la plateforme
export const isAdmin = (env, user) => !!user && String(env.ADMIN_EMAILS || "").toLowerCase().split(/[\s,]+/).filter(Boolean).includes(String(user.email).toLowerCase());

// Admin : toute la plateforme (tous les comptes)
export async function costsReport(env, user, t = now()) {
  const U = "1 = 1 AND ? IS NOT NULL";
  const since = t - 30 * DAY;
  const q = (sql, ...b) => env.DB.prepare(sql).bind(...b).all().then(r => r.results);
  const [events, runs, agents, chatMsgs] = await Promise.all([
    q(`SELECT agent_id, kind, model, SUM(input_tokens) AS tin, SUM(output_tokens) AS tout, SUM(cache_read) AS cr, SUM(cache_write) AS cw,
              SUM(units) AS units, COUNT(*) AS calls, SUM(cost_micros) AS cost FROM usage_events
       WHERE ${U} AND created_at > ? GROUP BY agent_id, kind, model`, user.id, since),
    q(`SELECT agent_id, COUNT(*) AS n FROM agent_runs WHERE ${U} AND created_at > ? GROUP BY agent_id`, user.id, since),
    q(`SELECT a.id, a.code, a.name, a.spec, COALESCE(m.name, a.project) AS mission FROM agents a LEFT JOIN missions m ON m.id = a.mission_id
       WHERE ${U} ORDER BY a.created_at`, user.id),
    q(`SELECT COUNT(*) AS n FROM messages WHERE ${U} AND role = 'user' AND created_at > ?`, user.id, since)
  ]);
  const daily = await q(`SELECT created_at AS t, cost_micros AS c FROM usage_events WHERE ${U} AND created_at > ?`, user.id, since);
  const runTimes = await q(`SELECT created_at AS t FROM agent_runs WHERE ${U} AND created_at > ?`, user.id, since);

  // Période de mesure réelle (depuis le premier événement, max 30 jours)
  const first = await env.DB.prepare(`SELECT MIN(created_at) AS t FROM usage_events WHERE ${U}`).bind(user.id).first();
  const days = Math.max(1, Math.min(30, (t - (first && first.t ? first.t : t - DAY)) / DAY));

  const runCount = Object.fromEntries(runs.map(r => [r.agent_id, r.n]));
  const typeOf = a => { try { return JSON.parse(a.spec || "{}").type || "manual"; } catch (_) { return "manual"; } };
  const rows = agents.map(a => {
    const ev = events.filter(e => e.agent_id === a.id);
    const ai = ev.filter(e => e.model).reduce((s, e) => s + e.cost, 0);
    const mail = ev.filter(e => e.kind === "email").reduce((s, e) => s + e.cost, 0);
    const nRuns = runCount[a.id] || 0;
    const infra = Math.round(nRuns * INFRA_PRICES.agentRun * 1e6);
    const type = typeOf(a);
    const models = [...new Set(ev.filter(e => e.model).map(e => modelLabel(e.model)))];
    return {
      code: a.code, name: a.name, mission: a.mission, type,
      model: models.join(" · ") || (type === "gmail_drafts" ? modelLabel(modelFor(env, "draft")) : type.startsWith("gmail_") ? "Aucun (lit le classement partagé)" : "Aucun (vérification technique)"),
      calls: ev.filter(e => e.model).reduce((s, e) => s + e.calls, 0),
      tokensIn: ev.reduce((s, e) => s + e.tin + e.cr + e.cw, 0), tokensOut: ev.reduce((s, e) => s + e.tout, 0),
      emails: ev.filter(e => e.kind === "email").reduce((s, e) => s + e.calls, 0), runs: nRuns,
      ai, mail, infra, total: ai + mail + infra
    };
  });
  const shared = events.filter(e => !e.agent_id);
  const sum = (arr, k = "cost") => arr.reduce((s, e) => s + (e[k] || 0), 0);
  const classify = shared.filter(e => e.kind === "classify");
  const chat = shared.filter(e => e.kind === "chat");
  const lines = [
    ...rows,
    { code: "—", name: "Lecture de la boîte mail", mission: "Partagé par les agents Gmail", type: "classify",
      model: [...new Set(classify.map(e => modelLabel(e.model)))].join(" · ") || modelLabel(modelFor(env, "classify")),
      calls: sum(classify, "calls"), tokensIn: sum(classify, "tin") + sum(classify, "cr") + sum(classify, "cw"), tokensOut: sum(classify, "tout"),
      emails: 0, runs: 0, ai: sum(classify), mail: 0, infra: 0, total: sum(classify), units: sum(classify, "units") },
    { code: "—", name: "Chat avec Nexus", mission: "Conversations", type: "chat",
      model: [...new Set(chat.map(e => modelLabel(e.model)))].join(" · ") || modelLabel(modelFor(env, "chat")),
      calls: sum(chat, "calls"), tokensIn: sum(chat, "tin") + sum(chat, "cr") + sum(chat, "cw"), tokensOut: sum(chat, "tout"),
      cacheRead: sum(chat, "cr"), emails: 0, runs: 0, ai: sum(chat), mail: 0, infra: 0, total: sum(chat) }
  ];

  // Série quotidienne (30 jours)
  const series = {};
  for (let d = 29; d >= 0; d--) series[dayKey(t - d * DAY)] = 0;
  daily.forEach(e => { const k = dayKey(e.t); if (k in series) series[k] += e.c; });
  runTimes.forEach(r => { const k = dayKey(r.t); if (k in series) series[k] += INFRA_PRICES.agentRun * 1e6; });

  // Coûts unitaires mesurés (USD), avec repli sur les estimations
  const per = (cost, n, fb) => n > 0 ? cost / 1e6 / n : fb;
  const drafts = events.filter(e => e.kind === "draft");
  const mails = events.filter(e => e.kind === "email");
  const unit = {
    classify: per(sum(classify), sum(classify, "units"), UNIT_FALLBACK.classify),
    draft: per(sum(drafts), sum(drafts, "calls"), UNIT_FALLBACK.draft),
    chat: per(sum(chat), sum(chat, "calls"), UNIT_FALLBACK.chat),
    email: UNIT_FALLBACK.email, run: UNIT_FALLBACK.run
  };
  const measured = { classify: sum(classify, "units") > 0, draft: sum(drafts, "calls") > 0, chat: sum(chat, "calls") > 0 };
  const volumes = {
    emailsPerDay: sum(classify, "units") / days, draftsPerDay: sum(drafts, "calls") / days, chatPerDay: sum(chat, "calls") / days,
    alertsPerDay: sum(mails, "calls") / days, runsPerDay: runTimes.length / days, agents: agents.length
  };
  const total30 = lines.reduce((s, l) => s + l.total, 0);
  const today = series[dayKey(t)] || 0;
  return {
    accounts: (await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first()).n,
    generatedAt: t, measuredDays: days, elapsedDays: first && first.t ? (t - first.t) / DAY : 0, currency: "USD",
    totals: { today, last30: total30, perDay: total30 / days, projectedMonth: total30 / days * 30 },
    lines, series: Object.entries(series).map(([day, micros]) => ({ day, micros: Math.round(micros) })),
    unit, measured, volumes,
    routing: [
      { task: "Classement des emails", model: modelLabel(modelFor(env, "classify")), price: MODEL_PRICES[modelFor(env, "classify")] },
      { task: "Brouillons de réponse", model: modelLabel(modelFor(env, "draft")), price: MODEL_PRICES[modelFor(env, "draft")] },
      { task: "Chat avec Nexus", model: modelLabel(modelFor(env, "chat")), price: MODEL_PRICES[modelFor(env, "chat")] },
      { task: "Surveillance de site, SSL, résumés", model: "Aucun modèle", price: null }
    ],
    infra: INFRA_PRICES,
    stripe: { pct: 1.5, fixedEur: 0.25, billingPct: 0.7 }
  };
}
