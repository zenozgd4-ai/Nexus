// API de données : conversations, missions, agents et réglages

import { now, newId, json, readJson, HttpError, clip } from "./lib.js";
import { applyUpdate, reportEmail } from "./insights.js";
import { sendEmail } from "./runner.js";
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

// GET /api/agents/:code/settings
export async function getSettings(env, user, code) {
  const a = await findAgent(env, user, code);
  const history = (await env.DB.prepare("SELECT label, settings, created_at FROM agent_versions WHERE agent_id = ? ORDER BY created_at DESC LIMIT 10")
    .bind(a.id).all()).results;
  return json({
    current: a.settings ? JSON.parse(a.settings) : null,
    history: history.map(h => ({ t: new Date(h.created_at).toISOString(), label: h.label, settings: JSON.parse(h.settings) }))
  });
}

// PUT /api/agents/:code/settings { settings, previous, label }
export async function putSettings(request, env, user, code) {
  const a = await findAgent(env, user, code);
  const body = await readJson(request, 64 * 1024);
  if (!body.settings || typeof body.settings !== "object") throw new HttpError(400, "Réglages manquants");
  const s = body.settings;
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
  if (plan.type !== "action" && plan.type !== "update") throw new HttpError(400, "Ce message ne propose pas d'action");
  if (plan.done) return json({ ok: true, already: true, plan });
  if (plan.type === "update") {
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
