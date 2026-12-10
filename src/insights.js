// Performance des agents, rapports et modifications de réglages proposées par Nexus
//
// Les chiffres viennent toujours de la base (agent_runs), jamais du modèle :
// Nexus choisit les agents et la période, le serveur calcule.

import { now, newId, json, readJson, HttpError, clip } from "./lib.js";
import { refreshSchedule } from "./runner.js";

const HOUR = 3600_000, DAY = 24 * HOUR;
export const PERIODS = {
  "24h": { ms: DAY, bucket: HOUR, n: 24, fr: "24 dernières heures", en: "last 24 hours" },
  "7d": { ms: 7 * DAY, bucket: DAY, n: 7, fr: "7 derniers jours", en: "last 7 days" },
  "30d": { ms: 30 * DAY, bucket: DAY, n: 30, fr: "30 derniers jours", en: "last 30 days" }
};
const TYPE_LABEL = {
  uptime: "Disponibilité", performance: "Performance", page: "Page", ssl: "Certificat SSL", report: "Résumé quotidien",
  gmail_triage: "Gmail · tri", gmail_urgent: "Gmail · urgences", gmail_drafts: "Gmail · brouillons", gmail_digest: "Gmail · résumé",
  stripe: "Stripe · paiements", stripe_webhooks: "Stripe · webhooks", github: "GitHub", cloudflare: "Cloudflare", manual: "En attente d'un outil"
};
const codesOf = list => [...new Set((Array.isArray(list) ? list : []).map(String))].filter(c => /^AG-\d{2,4}$/.test(c)).slice(0, 20);

// Statistiques par agent sur une période, avec une série par tranche (heure ou jour)
export async function agentStats(env, userId, codes, periodKey, t = now()) {
  const P = PERIODS[periodKey] || PERIODS["7d"];
  const list = codesOf(codes);
  const where = list.length ? ` AND a.code IN (${list.map(() => "?").join(",")})` : "";
  const agents = (await env.DB.prepare(
    `SELECT a.id, a.code, a.name, a.status, a.situation, a.spec, a.autonomy, a.last_activity, a.next_run, COALESCE(m.name, a.project) AS mission
     FROM agents a LEFT JOIN missions m ON m.id = a.mission_id WHERE a.user_id = ?${where} ORDER BY a.created_at LIMIT 20`
  ).bind(userId, ...list).all()).results;
  if (!agents.length) return { period: periodKey in PERIODS ? periodKey : "7d", agents: [] };
  const ids = agents.map(a => a.id), q = ids.map(() => "?").join(",");
  const since = t - P.ms;
  const start = Math.floor(since / P.bucket) * P.bucket;
  const [totals, buckets, lastFail] = await Promise.all([
    env.DB.prepare(
      `SELECT agent_id, COUNT(*) AS runs, SUM(ok) AS ok, SUM(alert) AS alerts, AVG(latency_ms) AS lat, MAX(latency_ms) AS latmax
       FROM agent_runs WHERE agent_id IN (${q}) AND created_at >= ? GROUP BY agent_id`
    ).bind(...ids, since).all(),
    env.DB.prepare(
      `SELECT agent_id, CAST((created_at - ?) / ? AS INTEGER) AS b, COUNT(*) AS runs, SUM(ok) AS ok, AVG(latency_ms) AS lat
       FROM agent_runs WHERE agent_id IN (${q}) AND created_at >= ? GROUP BY agent_id, b`
    ).bind(start, P.bucket, ...ids, start).all(),
    env.DB.prepare(
      `SELECT agent_id, summary, created_at FROM (
         SELECT agent_id, summary, created_at, ROW_NUMBER() OVER (PARTITION BY agent_id ORDER BY created_at DESC) AS rn
         FROM agent_runs WHERE agent_id IN (${q}) AND created_at >= ? AND ok = 0) WHERE rn = 1`
    ).bind(...ids, since).all()
  ]);
  const tot = new Map(totals.results.map(r => [r.agent_id, r]));
  const lf = new Map(lastFail.results.map(r => [r.agent_id, r]));
  const nb = Math.ceil((t - start) / P.bucket);
  return {
    period: periodKey in PERIODS ? periodKey : "7d",
    from: since, to: t, bucketMs: P.bucket,
    agents: agents.map(a => {
      let spec = {};
      try { spec = a.spec ? JSON.parse(a.spec) : {}; } catch (_) {}
      const r = tot.get(a.id) || { runs: 0, ok: 0, alerts: 0, lat: null, latmax: null };
      const series = Array.from({ length: nb }, (_, i) => ({ t: start + i * P.bucket, runs: 0, ok: 0, lat: null }));
      buckets.results.filter(b => b.agent_id === a.id).forEach(b => {
        const s = series[Math.floor(b.b)];
        if (s) { s.runs = b.runs; s.ok = b.ok; s.lat = b.lat == null ? null : Math.round(b.lat); }
      });
      const f = lf.get(a.id);
      return {
        code: a.code, name: a.name, mission: a.mission, type: spec.type || "manual", typeLabel: TYPE_LABEL[spec.type] || TYPE_LABEL.manual,
        target: spec.url || spec.repo || spec.zone || null, every: spec.every || null, time: spec.time || null, autonomy: a.autonomy,
        status: a.status, situation: a.situation, next: a.next_run, lastActivity: a.last_activity,
        runs: r.runs, ok: r.ok || 0, okRate: r.runs ? Math.round(1000 * (r.ok || 0) / r.runs) / 10 : null,
        alerts: r.alerts || 0, latencyAvg: r.lat == null ? null : Math.round(r.lat), latencyMax: r.latmax,
        lastFailure: f ? { at: f.created_at, summary: f.summary } : null,
        series: series.map(s => ({ t: s.t, runs: s.runs, okRate: s.runs ? Math.round(100 * s.ok / s.runs) : null, lat: s.lat }))
      };
    })
  };
}

// Version compacte pour le modèle (résultat de l'outil agent_stats)
export function statsForModel(st) {
  const iso = ms => ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC" : null;
  return {
    period: st.period,
    agents: st.agents.map(a => ({
      code: a.code, name: a.name, mission: a.mission, type: a.type, target: a.target, every_minutes: a.every, time: a.time,
      autonomy: a.autonomy, status: a.status, situation: a.situation, runs: a.runs, success_rate_pct: a.okRate,
      alerts_sent: a.alerts, latency_avg_ms: a.latencyAvg, latency_max_ms: a.latencyMax,
      last_failure: a.lastFailure ? { at: iso(a.lastFailure.at), summary: a.lastFailure.summary } : null,
      series_success_pct: a.series.map(s => s.okRate)
    }))
  };
}

// Carte « rapport » : chiffres calculés ici, texte de Nexus
export async function toReport(env, userId, input, t = now()) {
  const period = PERIODS[input.period] ? input.period : "7d";
  const st = await agentStats(env, userId, input.codes, period, t);
  if (!st.agents.length) return null;
  const runs = st.agents.reduce((s, a) => s + a.runs, 0), ok = st.agents.reduce((s, a) => s + a.ok, 0);
  const lat = st.agents.filter(a => a.latencyAvg != null);
  return {
    type: "report",
    title: clip(input.title || "Rapport de performance", 80),
    period, from: st.from, to: st.to, bucketMs: st.bucketMs,
    summary: clip(input.summary || "", 1200),
    highlights: (Array.isArray(input.highlights) ? input.highlights : []).slice(0, 5).map(h => clip(String(h), 200)),
    kpi: {
      agents: st.agents.length, runs, okRate: runs ? Math.round(1000 * ok / runs) / 10 : null,
      alerts: st.agents.reduce((s, a) => s + a.alerts, 0),
      inAlert: st.agents.filter(a => a.status === "Alerte").length,
      latencyAvg: lat.length ? Math.round(lat.reduce((s, a) => s + a.latencyAvg, 0) / lat.length) : null
    },
    agents: st.agents.map(a => ({
      code: a.code, name: a.name, typeLabel: a.typeLabel, status: a.status, runs: a.runs, okRate: a.okRate, alerts: a.alerts,
      latencyAvg: a.latencyAvg, lastFailure: a.lastFailure, series: a.series.map(s => [s.okRate, s.lat])
    }))
  };
}

// ---------- Modification de réglages ----------
const FREQ_MIN = { "5 min": 5, "15 min": 15, "Toutes les heures": 60, "2 fois par jour": 720, "Tous les jours": 1440, "Toutes les semaines": 10080 };
const AUTONOMY = ["Observer", "Suggérer", "Agir avec accord", "Agir seul"];
const URL_TYPES = ["uptime", "performance", "page", "ssl"];
const DAILY_TYPES = ["report", "gmail_digest"];
const fmtEvery = m => m == null ? "—" : m % 1440 === 0 ? (m === 1440 ? "chaque jour" : `tous les ${m / 1440} jours`) : m % 60 === 0 ? (m === 60 ? "toutes les heures" : `toutes les ${m / 60} h`) : `toutes les ${m} min`;

// Vérifie et prépare une modification : renvoie la carte avec « avant → après » (rien n'est écrit ici)
export async function toUpdate(env, userId, input, maxAutonomy = 3) {
  const code = String(input.code || "");
  const a = await env.DB.prepare("SELECT id, code, name, mission, autonomy, spec, settings, status FROM agents WHERE user_id = ? AND code = ?").bind(userId, code).first();
  if (!a) return null;
  let spec = {};
  try { spec = a.spec ? JSON.parse(a.spec) : {}; } catch (_) {}
  const c = input.changes && typeof input.changes === "object" ? input.changes : input;
  const changes = [], notes = [];
  const type = spec.type || "manual";

  if (c.every_minutes != null) {
    const v = parseInt(c.every_minutes, 10);
    const min = ["uptime", "page", "performance"].includes(type) ? 2 : 5;
    if (DAILY_TYPES.includes(type) || type === "ssl") notes.push("La fréquence de cet agent est fixe (une fois par jour) : utilise l'heure d'envoi.");
    else if (!Number.isFinite(v) || v < min || v > 10080) notes.push(`Fréquence refusée : entre ${min} min et 7 jours.`);
    else if (v !== spec.every) changes.push({ field: "every", label: "Fréquence", from: fmtEvery(spec.every), to: fmtEvery(v), value: v });
  }
  if (c.time != null) {
    const v = String(c.time);
    if (!DAILY_TYPES.includes(type)) notes.push("L'heure d'envoi ne concerne que les résumés quotidiens.");
    else if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) notes.push("Heure refusée : format HH:MM.");
    else if (v !== spec.time) changes.push({ field: "time", label: "Heure d'envoi", from: spec.time || "08:00", to: v, value: v });
  }
  if (c.url != null) {
    const v = String(c.url).trim();
    if (!URL_TYPES.includes(type)) notes.push("Cet agent ne surveille pas une adresse web.");
    else if (!/^https?:\/\/[^\s]{3,300}$/i.test(v)) notes.push("Adresse refusée : elle doit commencer par https://.");
    else if (v !== spec.url) changes.push({ field: "url", label: "Adresse surveillée", from: spec.url || "—", to: v, value: v });
  }
  if (c.repo != null) {
    const v = String(c.repo).trim();
    if (type !== "github") notes.push("Seuls les agents GitHub surveillent un dépôt.");
    else if (v && !/^[\w.-]+\/[\w.-]+$/.test(v)) notes.push("Dépôt refusé : format propriétaire/nom.");
    else if (v !== (spec.repo || "")) changes.push({ field: "repo", label: "Dépôt", from: spec.repo || "tous les dépôts du jeton", to: v || "tous les dépôts du jeton", value: v });
  }
  if (c.zone != null) {
    const v = String(c.zone).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (type !== "cloudflare") notes.push("Seuls les agents Cloudflare surveillent un domaine.");
    else if (v && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v)) notes.push("Domaine refusé : format exemple.com.");
    else if (v !== (spec.zone || "")) changes.push({ field: "zone", label: "Domaine", from: spec.zone || "tous les domaines du jeton", to: v || "tous les domaines du jeton", value: v });
  }
  if (c.autonomy != null) {
    const v = parseInt(c.autonomy, 10);
    if (!(v >= 0 && v <= 3)) notes.push("Autonomie refusée : niveau de 0 à 3.");
    else if (v > maxAutonomy) notes.push(`Autonomie refusée : ton réglage actuel limite les agents à « ${AUTONOMY[maxAutonomy]} ».`);
    else if (v !== a.autonomy) changes.push({ field: "autonomy", label: "Autonomie", from: AUTONOMY[a.autonomy], to: AUTONOMY[v], value: v });
  }
  if (c.name != null) {
    const v = clip(String(c.name), 40);
    if (v && v !== a.name) changes.push({ field: "name", label: "Nom", from: a.name, to: v, value: v });
  }
  if (c.task != null) {
    const v = clip(String(c.task), 500);
    if (v && v !== a.mission) changes.push({ field: "task", label: "Mission", from: a.mission, to: v, value: v });
  }
  if (!changes.length && !notes.length) return null;
  return { type: "update", code: a.code, nm: a.name, status: a.status, reason: clip(input.reason || "", 200), changes, notes };
}

// Applique une carte « update » confirmée ; l'ancienne version des réglages est gardée dans l'historique
export async function applyUpdate(env, user, plan) {
  const a = await env.DB.prepare("SELECT id, name, mission, autonomy, spec, settings, status FROM agents WHERE user_id = ? AND code = ?").bind(user.id, plan.code).first();
  if (!a) throw new HttpError(404, "Agent introuvable");
  let spec = {}, settings = null;
  try { spec = a.spec ? JSON.parse(a.spec) : {}; } catch (_) {}
  try { settings = a.settings ? JSON.parse(a.settings) : null; } catch (_) {}
  const previous = settings ? JSON.stringify(settings) : null;
  let name = a.name, mission = a.mission, autonomy = a.autonomy;
  for (const ch of plan.changes) {
    if (ch.field === "every") {
      spec.every = ch.value;
      if (settings && settings.schedule) {
        const label = Object.keys(FREQ_MIN).find(k => FREQ_MIN[k] === ch.value);
        if (label) settings.schedule.freq = label; else delete settings.schedule.freq;
      }
    } else if (ch.field === "time") {
      spec.time = ch.value;
      if (settings && settings.schedule) settings.schedule.time = ch.value;
    } else if (ch.field === "url") {
      spec.url = ch.value;
    } else if (ch.field === "repo") {
      if (ch.value) spec.repo = ch.value; else delete spec.repo;
    } else if (ch.field === "zone") {
      if (ch.value) spec.zone = ch.value; else delete spec.zone;
    } else if (ch.field === "autonomy") {
      autonomy = ch.value;
      if (settings && settings.autonomy) settings.autonomy.level = ch.value;
    } else if (ch.field === "name") {
      name = ch.value;
    } else if (ch.field === "task") {
      mission = ch.value;
      if (settings && settings.goal) settings.goal.mission = ch.value;
    }
  }
  const t = now();
  const stmts = [];
  if (previous) stmts.push(env.DB.prepare("INSERT INTO agent_versions (id, agent_id, label, settings, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(newId(), a.id, "Avant la modification par Nexus", previous, t));
  stmts.push(env.DB.prepare(
    `UPDATE agents SET name = ?, mission = ?, autonomy = ?, spec = ?, settings = ?, state = CASE WHEN ? THEN NULL ELSE state END,
       next_run_at = CASE WHEN status = 'Pause' THEN next_run_at ELSE ? END, updated_at = ? WHERE id = ?`
  ).bind(name, mission, autonomy, JSON.stringify(spec), settings ? JSON.stringify(settings) : a.settings,
    plan.changes.some(ch => ch.field === "url" || ch.field === "repo" || ch.field === "zone") ? 1 : 0, t, t, a.id));
  await env.DB.batch(stmts);
  await refreshSchedule(env, a.id).catch(e => console.error("refreshSchedule", e && e.message));
  return { versioned: !!previous };
}

// ---------- Rapport par email ----------
const escH = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const STATUS_EN = { "En cours": "Running", "Alerte": "Alert", "En attente": "Waiting", "Pause": "Paused" };
const TYPE_EN = {
  "Disponibilité": "Uptime", "Performance": "Performance", "Page": "Page", "Certificat SSL": "SSL certificate", "Résumé quotidien": "Daily summary",
  "Gmail · tri": "Gmail · sorting", "Gmail · urgences": "Gmail · emergencies", "Gmail · brouillons": "Gmail · drafts", "Gmail · résumé": "Gmail · summary",
  "Stripe · paiements": "Stripe · payments", "Stripe · webhooks": "Stripe · webhooks", "GitHub": "GitHub", "Cloudflare": "Cloudflare", "En attente d'un outil": "Waiting for a tool"
};

export function reportEmail(plan, en) {
  const L = (fr, e) => en ? e : fr;
  const P = PERIODS[plan.period] || PERIODS["7d"];
  const k = plan.kpi;
  const pct = v => v == null ? "—" : `${String(v).replace(".", en ? "." : ",")} %`;
  const lines = [];
  lines.push(L(`Période : ${P.fr}.`, `Period: ${P.en}.`));
  lines.push(`<b>${pct(k.okRate)}</b> ${L("de passages réussis", "successful runs")} · <b>${k.runs}</b> ${L("passages", "runs")} · <b>${k.alerts}</b> ${L("alertes envoyées", "alerts sent")}${k.latencyAvg != null ? ` · <b>${k.latencyAvg} ms</b> ${L("en moyenne", "average")}` : ""}`);
  if (plan.summary) lines.push(escH(plan.summary));
  if (plan.highlights && plan.highlights.length) lines.push(plan.highlights.map(h => "• " + escH(h)).join("<br>"));
  const bar = v => {
    if (v == null) return `<td style="width:6px;padding:0 1px"><div style="height:22px;background:#1d232a;border-radius:2px"></div></td>`;
    const h = Math.max(3, Math.round(22 * v / 100));
    const c = v >= 99 ? "#5fb184" : v >= 90 ? "#e0a35a" : "#e5675a";
    return `<td style="width:6px;padding:0 1px;vertical-align:bottom"><div style="height:${h}px;background:${c};border-radius:2px"></div></td>`;
  };
  const rows = plan.agents.map(a => `<tr>
    <td style="padding:10px 0;border-top:1px solid #232a32;font-size:13px;color:#e8ecf0;vertical-align:top">
      <b>${escH(a.name)}</b> <span style="color:#e09f5a;font-family:monospace">${a.code}</span><br>
      <span style="color:#8a95a3;font-size:12px">${escH(en ? (TYPE_EN[a.typeLabel] || a.typeLabel) : a.typeLabel)} · ${escH(en ? (STATUS_EN[a.status] || a.status) : a.status)}</span>
    </td>
    <td style="padding:10px 0 10px 10px;border-top:1px solid #232a32;font-size:13px;color:#c9d1da;text-align:right;white-space:nowrap;vertical-align:top">
      ${pct(a.okRate)}<br><span style="color:#8a95a3;font-size:12px">${a.latencyAvg != null ? a.latencyAvg + " ms · " : ""}${a.alerts} ${L("alertes", "alerts")}</span>
    </td></tr>
    ${a.runs ? `<tr><td colspan="2" style="padding:0 0 10px"><table cellpadding="0" cellspacing="0"><tr>${a.series.map(s => bar(s[0])).join("")}</tr></table></td></tr>` : ""}`).join("");
  lines.push(`<table width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 12px">${rows}</table>`);
  return { subject: plan.title || L("Rapport de performance", "Performance report"), lines };
}
