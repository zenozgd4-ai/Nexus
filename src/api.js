// API de données : conversations, missions, agents et réglages

import { now, newId, json, readJson, HttpError, clip } from "./lib.js";
import { applyUpdate, reportEmail, agentStats } from "./insights.js";
import { sendEmail, inferSpec, recentRuns, intervalMin, refreshSchedule } from "./runner.js";
import { createBrowserAgent, startBrowserRun } from "./browser.js";
import { recordEmail } from "./costs.js";

const AUTONOMY = ["Observer", "Suggérer", "Agir avec accord", "Agir seul"];

// GET /api/bootstrap : tout ce qu'il faut au chat au démarrage
export async function bootstrap(env, user) {
  const [convs, missions, agents] = await Promise.all([
    env.DB.prepare("SELECT id, title, updated_at AS t FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 200").bind(user.id).all(),
    env.DB.prepare(
      `SELECT m.id, m.name, m.kind, (SELECT COUNT(*) FROM agents a WHERE a.mission_id = m.id) AS n
       FROM missions m WHERE m.user_id = ? AND m.status = 'active' ORDER BY m.created_at DESC LIMIT 20`
    ).bind(user.id).all(),
    env.DB.prepare("SELECT code, name, permanent FROM agents WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").bind(user.id).all()
  ]);
  return json({
    user: { email: user.email, name: user.name, plan: user.plan },
    conversations: convs.results,
    missions: missions.results.map(m => ({ id: m.id, name: m.name, meta: m.n + (m.n > 1 ? " agents" : " agent") })),
    agents: agents.results.map(a => ({ code: a.code, name: a.name, perm: !!a.permanent }))
  });
}

// GET /api/conversations/:id
export async function getConversation(env, user, id) {
  const c = await env.DB.prepare("SELECT id, title FROM conversations WHERE id = ? AND user_id = ?").bind(id, user.id).first();
  if (!c) throw new HttpError(404, "Conversation introuvable");
  const msgs = (await env.DB.prepare(
    "SELECT id, role, content, plan FROM messages WHERE conversation_id = ? ORDER BY created_at LIMIT 500"
  ).bind(id).all()).results;
  return json({
    id: c.id, title: c.title,
    messages: msgs.map(m => ({ id: m.id, role: m.role, text: m.content, plan: m.plan ? JSON.parse(m.plan) : null }))
  });
}

// PATCH /api/conversations/:id { title }
export async function renameConversation(request, env, user, id) {
  const body = await readJson(request, 2048);
  const title = clip(body.title, 120);
  if (!title) throw new HttpError(400, "Titre vide");
  const r = await env.DB.prepare("UPDATE conversations SET title = ? WHERE id = ? AND user_id = ?").bind(title, id, user.id).run();
  if (!r.meta.changes) throw new HttpError(404, "Conversation introuvable");
  return json({ ok: true });
}

// DELETE /api/conversations/:id
export async function deleteConversation(env, user, id) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM messages WHERE conversation_id = ? AND user_id = ?").bind(id, user.id),
    env.DB.prepare("DELETE FROM conversations WHERE id = ? AND user_id = ?").bind(id, user.id)
  ]);
  return json({ ok: true });
}

// POST /api/missions { messageId } : lance l'équipe proposée dans ce message
export async function launchMission(request, env, user) {
  const body = await readJson(request, 4096);
  const msg = await env.DB.prepare("SELECT id, plan FROM messages WHERE id = ? AND user_id = ? AND role = 'nexus'")
    .bind(String(body.messageId || ""), user.id).first();
  if (!msg || !msg.plan) throw new HttpError(404, "Équipe introuvable");
  const plan = JSON.parse(msg.plan);
  if (plan.launched) return json({ ok: true, already: true, missionId: plan.missionId, codes: plan.agents.map(a => a.code), plan });

  // Codes définitifs : à la suite des agents existants
  const count = (await env.DB.prepare("SELECT COUNT(*) AS n FROM agents WHERE user_id = ?").bind(user.id).first()).n;
  const taken = new Set((await env.DB.prepare("SELECT code FROM agents WHERE user_id = ?").bind(user.id).all()).results.map(r => r.code));
  let next = count + 1;
  const nextCode = () => { let c; do { c = "AG-" + String(next++).padStart(2, "0"); } while (taken.has(c)); taken.add(c); return c; };

  const missionId = newId();
  const t = now();
  const project = plan.project || plan.name;
  const stmts = [
    env.DB.prepare("INSERT INTO missions (id, user_id, name, kind, message_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(missionId, user.id, plan.name, plan.kind, msg.id, t)
  ];
  plan.agents.forEach(a => {
    a.code = nextCode();
    stmts.push(env.DB.prepare(
      `INSERT INTO agents (id, user_id, mission_id, code, name, mission, project, permanent, autonomy, status, situation, next_run, spec, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'En attente', 'Premier passage dans la minute', 'Dans la minute', ?, ?, ?)`
    ).bind(newId(), user.id, missionId, a.code, a.nm, a.ds, project, a.perm ? 1 : 0, a.lvl, a.spec ? JSON.stringify(a.spec) : null, t, t));
  });
  plan.launched = true;
  plan.missionId = missionId;
  stmts.push(env.DB.prepare("UPDATE messages SET plan = ? WHERE id = ?").bind(JSON.stringify(plan), msg.id));
  await env.DB.batch(stmts);
  return json({ ok: true, missionId, codes: plan.agents.map(a => a.code), plan });
}

// GET /api/agents (connecté) : même format CSV que le Google Sheet, avec le code en 8e colonne
export async function agentsCsv(env, user) {
  const rows = (await env.DB.prepare(
    `SELECT a.code, a.name, a.mission, a.status, a.last_activity, a.situation, a.next_run, a.permanent,
            COALESCE(m.name, a.project) AS project
     FROM agents a LEFT JOIN missions m ON m.id = a.mission_id
     WHERE a.user_id = ? ORDER BY a.created_at`
  ).bind(user.id).all()).results;
  const q = v => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
  const fmt = ms => ms ? new Date(ms).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Lisbon" }).replace(",", "") : "—";
  const lines = [["Nom", "Mission", "Statut", "Dernière activité", "Situation", "Prochain passage", "Projet", "Code", "Type"].map(q).join(",")];
  rows.forEach(r => lines.push([r.name, r.mission, r.status, fmt(r.last_activity), r.situation, r.next_run || "—", r.project, r.code, r.permanent ? "Permanent" : "Temporaire"].map(q).join(",")));
  return new Response(lines.join("\n"), { headers: { "content-type": "text/csv;charset=UTF-8", "cache-control": "no-store", "x-nexus-source": "db" } });
}

async function findAgent(env, user, code) {
  const a = await env.DB.prepare("SELECT id, code, settings FROM agents WHERE user_id = ? AND code = ?").bind(user.id, code).first();
  if (!a) throw new HttpError(404, "Agent introuvable");
  return a;
}

// Outils réellement utilisés par un agent, d'après ce qu'il exécute et les connecteurs du compte
const CONN_PROVIDERS = ["gmail", "stripe", "github", "cloudflare"];
async function realTools(env, user, code) {
  const a = await env.DB.prepare("SELECT name, mission, project, settings, spec FROM agents WHERE user_id = ? AND code = ?").bind(user.id, code).first();
  if (!a) return null;
  let spec = null;
  try { spec = a.spec ? JSON.parse(a.spec) : null; } catch (_) {}
  if (!spec) spec = inferSpec(a, a.project);
  const type = spec.type || "manual";
  const rows = (await env.DB.prepare(`SELECT provider, status, scopes FROM connections WHERE user_id = ? AND provider IN (${CONN_PROVIDERS.map(() => "?").join(",")})`)
    .bind(user.id, ...CONN_PROVIDERS).all()).results;
  const conn = {};
  rows.forEach(r => { conn[r.provider] = r; });
  const st = p => !conn[p] ? "missing" : (conn[p].status === "active" || (p === "gmail" && conn[p].status !== "expired")) ? "connected" : "expired";
  const host = (() => { try { return spec.url ? new URL(spec.url).hostname.toLowerCase() : ""; } catch (_) { return ""; } })();
  const cfZone = (() => {
    if (!host || !conn.cloudflare) return null;
    try { return (JSON.parse(conn.cloudflare.scopes || "{}").zones || []).find(z => host === z.name || host.endsWith("." + z.name)) || null; } catch (_) { return null; }
  })();
  const URL_T = ["uptime", "performance", "page", "ssl"];
  const t = [];
  // Site web
  t.push(URL_T.includes(type)
    ? { tool: "Site web", use: "read", detail: spec.url, status: "none" }
    : { tool: "Site web", use: "off", status: "none" });
  // Stripe
  t.push(type.startsWith("stripe")
    ? { tool: "Stripe", use: "read", detail: type === "stripe_webhooks" ? "Webhooks et livraisons d'événements" : "Paiements échoués et litiges", status: st("stripe") }
    : { tool: "Stripe", use: "off", status: st("stripe") });
  // Cloudflare : agent dédié, ou diagnostic ajouté aux alertes de panne
  if (type === "cloudflare") t.push({ tool: "Cloudflare", use: "read", detail: spec.zone ? spec.zone : "Tous les domaines du jeton", status: st("cloudflare") });
  else if ((type === "uptime" || type === "page") && cfZone && st("cloudflare") === "connected") t.push({ tool: "Cloudflare", use: "read", detail: "Diagnostic ajouté aux alertes de panne", status: "connected" });
  else t.push({ tool: "Cloudflare", use: "off", status: st("cloudflare") });
  // GitHub
  t.push(type === "github"
    ? { tool: "GitHub", use: "read", detail: spec.repo ? spec.repo : "Tous les dépôts du jeton", status: st("github") }
    : { tool: "GitHub", use: "off", status: st("github") });
  // Gmail
  const GM = {
    gmail_triage: ["write", "Ajoute des étiquettes, ne supprime rien"],
    gmail_drafts: ["write", "Prépare des brouillons, n'envoie jamais"],
    gmail_urgent: ["read", "Repère les emails urgents"],
    gmail_digest: ["read", "Résumé quotidien de la boîte"]
  };
  if (GM[type]) t.push({ tool: "Gmail", use: GM[type][0], detail: GM[type][1], status: st("gmail") });
  else if (type === "report" && st("gmail") === "connected") t.push({ tool: "Gmail", use: "read", detail: "Chiffres de la boîte dans le résumé", status: "connected" });
  else t.push({ tool: "Gmail", use: "off", status: st("gmail") });
  t.push({ tool: "Google Sheets", use: "off", status: "soon" });
  t.push({ tool: "Navigateur", use: "off", status: "soon" });
  return { type, spec, tools: t };
}

// GET /api/agents/:code/settings
export async function getSettings(env, user, code) {
  const a = await findAgent(env, user, code);
  const real = await realTools(env, user, code).catch(e => { console.error("realTools", e && e.message); return null; });
  const history = (await env.DB.prepare("SELECT label, settings, created_at FROM agent_versions WHERE agent_id = ? ORDER BY created_at DESC LIMIT 10")
    .bind(a.id).all()).results;
  const current = a.settings ? JSON.parse(a.settings) : null;
  // Planning réellement appliqué par le moteur (pour que la fiche affiche la vérité)
  let run = null;
  if (real && real.spec) {
    const daily = real.type === "report" || real.type === "gmail_digest";
    run = { type: real.type, daily, every: daily ? 1440 : intervalMin(real.spec, current),
      time: (current && current.schedule && current.schedule.time) || real.spec.time || null,
      manual: real.type === "manual" || real.type === "browser" };
  }
  return json({
    current, run,
    tools: real ? real.tools : null,
    history: history.map(h => ({ t: new Date(h.created_at).toISOString(), label: h.label, settings: JSON.parse(h.settings) }))
  });
}

// PUT /api/agents/:code/settings { settings, previous, label }
export async function putSettings(request, env, user, code) {
  const a = await findAgent(env, user, code);
  const body = await readJson(request, 64 * 1024);
  if (!body.settings || typeof body.settings !== "object") throw new HttpError(400, "Réglages manquants");
  const s = body.settings;
  if (s.schedule && typeof s.schedule === "object") s.schedule.v = 2; // la fiche montre maintenant le vrai planning
  const stmts = [];
  if (body.previous && typeof body.previous === "object") {
    stmts.push(env.DB.prepare("INSERT INTO agent_versions (id, agent_id, label, settings, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(newId(), a.id, clip(body.label || "Version précédente", 60), JSON.stringify(body.previous), now()));
  }
  // Le nom de la mission et l'autonomie suivent les réglages
  const mission = s.goal && s.goal.mission ? clip(s.goal.mission, 500) : null;
  const level = s.autonomy && Number.isInteger(s.autonomy.level) ? Math.max(0, Math.min(3, s.autonomy.level)) : null;
  stmts.push(env.DB.prepare(
    "UPDATE agents SET settings = ?, mission = COALESCE(?, mission), autonomy = COALESCE(?, autonomy), next_run_at = ?, updated_at = ? WHERE id = ?"
  ).bind(JSON.stringify(s), mission, level, now(), now(), a.id));
  stmts.push(env.DB.prepare(
    "DELETE FROM agent_versions WHERE agent_id = ? AND id NOT IN (SELECT id FROM agent_versions WHERE agent_id = ? ORDER BY created_at DESC LIMIT 10)"
  ).bind(a.id, a.id));
  await env.DB.batch(stmts);
  await refreshSchedule(env, a.id).catch(e => console.error("refreshSchedule", e && e.message));
  return json({ ok: true });
}

export { AUTONOMY };

// ---------- Pause, reprise et suppression d'agents ----------
const ACTIONS = ["pause", "resume", "delete"];

// Applique une action à des agents de l'utilisateur ; renvoie les codes réellement concernés
export async function agentAction(env, user, action, codes) {
  if (!ACTIONS.includes(action)) throw new HttpError(400, "Action inconnue");
  const list = [...new Set((codes || []).map(String).filter(c => /^AG-\d{2,4}$/.test(c)))].slice(0, 50);
  if (!list.length) throw new HttpError(400, "Aucun agent indiqué");
  const rows = (await env.DB.prepare(
    `SELECT id, code, mission_id, status FROM agents WHERE user_id = ? AND code IN (${list.map(() => "?").join(",")})`
  ).bind(user.id, ...list).all()).results;
  if (!rows.length) throw new HttpError(404, "Agent introuvable");
  const t = now();
  const ids = rows.map(r => r.id), q = ids.map(() => "?").join(",");
  let done = rows;
  if (action === "pause") {
    done = rows.filter(r => r.status !== "Pause");
    if (done.length) await env.DB.prepare(`UPDATE agents SET status = 'Pause', next_run = 'En pause', next_run_at = NULL, updated_at = ? WHERE id IN (${done.map(() => "?").join(",")})`)
      .bind(t, ...done.map(r => r.id)).run();
  } else if (action === "resume") {
    done = rows.filter(r => r.status === "Pause");
    if (done.length) await env.DB.prepare(`UPDATE agents SET status = 'En attente', next_run = 'Dans la minute', next_run_at = ?, updated_at = ? WHERE id IN (${done.map(() => "?").join(",")})`)
      .bind(t, t, ...done.map(r => r.id)).run();
  } else {
    const missions = [...new Set(rows.map(r => r.mission_id).filter(Boolean))];
    const stmts = [
      env.DB.prepare(`DELETE FROM agent_runs WHERE agent_id IN (${q})`).bind(...ids),
      env.DB.prepare(`DELETE FROM agent_versions WHERE agent_id IN (${q})`).bind(...ids),
      env.DB.prepare(`DELETE FROM agents WHERE user_id = ? AND id IN (${q})`).bind(user.id, ...ids)
    ];
    // Une mission sans agent disparaît aussi
    if (missions.length) stmts.push(env.DB.prepare(
      `DELETE FROM missions WHERE user_id = ? AND id IN (${missions.map(() => "?").join(",")}) AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.mission_id = missions.id)`
    ).bind(user.id, ...missions));
    await env.DB.batch(stmts);
  }
  return done.map(r => r.code);
}

// POST /api/agents/:code/(pause|resume) et DELETE /api/agents/:code
export async function agentActionOne(env, user, code, action) {
  const done = await agentAction(env, user, action, [code]);
  return json({ ok: true, action, codes: done });
}

// POST /api/agents/actions { messageId } : confirme une action proposée par Nexus dans le chat
export async function confirmAgentAction(request, env, user) {
  const body = await readJson(request, 2048);
  const msg = await env.DB.prepare("SELECT id, plan FROM messages WHERE id = ? AND user_id = ? AND role = 'nexus'")
    .bind(String(body.messageId || ""), user.id).first();
  if (!msg || !msg.plan) throw new HttpError(404, "Action introuvable");
  const plan = JSON.parse(msg.plan);
  if (plan.type !== "action" && plan.type !== "update" && plan.type !== "browse") throw new HttpError(400, "Ce message ne propose pas d'action");
  if (plan.done) return json({ ok: true, already: true, plan });
  if (plan.type === "browse") {
    const agent = await createBrowserAgent(env, user, { name: plan.name, task: plan.task, url: plan.url });
    const r = await startBrowserRun(env, user, { task: plan.task, url: plan.url, agent });
    plan.runId = r.runId; plan.agentCode = r.agentCode; plan.agentName = agent.name;
  } else if (plan.type === "update") {
    if (!plan.changes || !plan.changes.length) throw new HttpError(400, "Aucun changement à appliquer");
    plan.versioned = (await applyUpdate(env, user, plan)).versioned;
  } else {
    plan.doneCodes = await agentAction(env, user, plan.action, plan.agents.map(a => a.code));
  }
  plan.done = true;
  await env.DB.prepare("UPDATE messages SET plan = ? WHERE id = ?").bind(JSON.stringify(plan), msg.id).run();
  return json({ ok: true, plan });
}

// POST /api/reports/email { messageId } : envoie un rapport affiché dans le chat à l'adresse du compte
export async function emailReport(request, env, user) {
  const body = await readJson(request, 2048);
  const msg = await env.DB.prepare("SELECT id, plan FROM messages WHERE id = ? AND user_id = ? AND role = 'nexus'")
    .bind(String(body.messageId || ""), user.id).first();
  if (!msg || !msg.plan) throw new HttpError(404, "Rapport introuvable");
  const plan = JSON.parse(msg.plan);
  if (plan.type !== "report") throw new HttpError(400, "Ce message ne contient pas de rapport");
  if ((plan.emailed || 0) >= 3) throw new HttpError(429, "Ce rapport a déjà été envoyé plusieurs fois.");
  const en = user.lang === "en";
  const { subject, lines } = reportEmail(plan, en);
  const ok = await sendEmail(env, user.email, subject, lines, en);
  if (!ok) throw new HttpError(502, "L'email n'a pas pu partir. Réessaie dans un instant.");
  await recordEmail(env, user.id, null);
  plan.emailed = (plan.emailed || 0) + 1;
  await env.DB.prepare("UPDATE messages SET plan = ? WHERE id = ?").bind(JSON.stringify(plan), msg.id).run();
  return json({ ok: true, to: user.email });
}

// POST /api/inspect { kind: "agent" | "mission", ref, conversationId? }
// Fiche d'un agent ou d'une mission affichée par Nexus dans la discussion (sans appel au modèle)
export async function inspectItem(request, env, user) {
  const body = await readJson(request, 2048);
  const en = user.lang === "en", L = (fr, e) => en ? e : fr;
  const kind = body.kind === "mission" ? "mission" : "agent";
  let plan, ask, answer;
  if (kind === "agent") {
    const code = String(body.ref || "");
    if (!/^AG-\d{2,4}$/.test(code)) throw new HttpError(400, "Agent introuvable");
    const st = await agentStats(env, user.id, [code], "7d");
    const a = st.agents[0];
    if (!a) throw new HttpError(404, "Agent introuvable");
    const row = await env.DB.prepare("SELECT id, mission AS task, spec FROM agents WHERE user_id = ? AND code = ?").bind(user.id, code).first();
    const runs = (await recentRuns(env, user.id, code)).slice(0, 5).map(r => ({ ok: !!r.ok, alert: !!r.alert, summary: r.summary, at: r.created_at }));
    const br = a.type === "browser" ? await env.DB.prepare("SELECT id FROM browser_runs WHERE agent_id = ? ORDER BY created_at DESC LIMIT 1").bind(row.id).first() : null;
    plan = {
      type: "info", kind, code: a.code, name: a.name, group: a.mission || "", task: row.task || "", typeLabel: a.typeLabel, target: a.target,
      status: a.status, situation: a.situation, next: a.next, autonomy: a.autonomy,
      kpi: { runs: a.runs, okRate: a.okRate, alerts: a.alerts, latencyAvg: a.latencyAvg }, lastFailure: a.lastFailure, runs,
      browserRun: br ? br.id : null
    };
    ask = L(`Fiche de l'agent ${a.name} (${a.code})`, `${a.name} (${a.code}) details`);
    answer = L(`Voici la fiche de **${a.name}**. Demande-moi si tu veux un rapport détaillé, changer un réglage ou le mettre en pause.`,
      `Here are the details of **${a.name}**. Ask me for a detailed report, to change a setting or to pause it.`);
  } else {
    const m = await env.DB.prepare("SELECT id, name, kind FROM missions WHERE id = ? AND user_id = ?").bind(String(body.ref || ""), user.id).first();
    if (!m) throw new HttpError(404, "Mission introuvable");
    const codes = (await env.DB.prepare("SELECT code FROM agents WHERE mission_id = ? ORDER BY created_at").bind(m.id).all()).results.map(r => r.code);
    const st = codes.length ? await agentStats(env, user.id, codes, "7d") : { agents: [] };
    const tot = st.agents.reduce((s, a) => ({ runs: s.runs + (a.runs || 0), ok: s.ok + (a.ok || 0), alerts: s.alerts + (a.alerts || 0) }), { runs: 0, ok: 0, alerts: 0 });
    plan = {
      type: "info", kind, id: m.id, name: m.name, missionKind: m.kind,
      kpi: { agents: st.agents.length, runs: tot.runs, okRate: tot.runs ? Math.round(1000 * tot.ok / tot.runs) / 10 : null, alerts: tot.alerts },
      agents: st.agents.map(a => ({ code: a.code, name: a.name, status: a.status, situation: a.situation, typeLabel: a.typeLabel, okRate: a.okRate }))
    };
    ask = L(`Fiche de la mission ${m.name}`, `${m.name} mission details`);
    answer = L(`Voici la mission **${m.name}** et ses agents. Touche un agent pour voir sa fiche, ou demande-moi un rapport.`,
      `Here is the **${m.name}** mission and its agents. Tap an agent to see its details, or ask me for a report.`);
  }
  // Dans la conversation ouverte, sinon une nouvelle
  let convId = typeof body.conversationId === "string" ? body.conversationId : null;
  const t = now();
  if (convId && !(await env.DB.prepare("SELECT id FROM conversations WHERE id = ? AND user_id = ?").bind(convId, user.id).first())) convId = null;
  const created = !convId;
  if (created) {
    convId = newId();
    await env.DB.prepare("INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").bind(convId, user.id, clip(ask, 48), t, t).run();
  }
  const uid = newId(), nid = newId();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)").bind(uid, convId, user.id, ask, t),
    env.DB.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content, plan, created_at) VALUES (?, ?, ?, 'nexus', ?, ?, ?)").bind(nid, convId, user.id, answer, JSON.stringify(plan), t + 1),
    env.DB.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").bind(t + 1, convId)
  ]);
  return json({ conversationId: convId, created, title: clip(ask, 48), messages: [
    { id: uid, role: "user", text: ask }, { id: nid, role: "nexus", text: answer, plan }
  ] });
}
