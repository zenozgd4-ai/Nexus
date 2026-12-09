// Connexion GitHub (jeton fine-grained en lecture seule) et agents qui surveillent les dépôts
//
// Sécurité :
//   - seuls les jetons fine-grained (github_pat_…) sont acceptés : ils sont limités aux dépôts
//     choisis par l'utilisateur ; les jetons classiques (ghp_…), qui ouvrent tout le compte, sont refusés ;
//   - le jeton est chiffré en base (AES-GCM, clé TOKEN_KEY) ;
//   - Nexus n'appelle que des routes GET : aucun commit, commentaire, issue ou fusion.

import { now, json, readJson, HttpError } from "./lib.js";
import { seal, unseal } from "./gmail.js";

const apiBase = env => (env.GITHUB_API_BASE || "https://api.github.com").replace(/\/$/, "");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TOKEN_RE = /^github_pat_[A-Za-z0-9_]{40,}$/;
const MAX_REPOS = 5;

class GhError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function gget(env, token, path, meta) {
  let res;
  try {
    res = await fetch(apiBase(env) + path, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "Nexus-agents"
      },
      signal: AbortSignal.timeout(12_000)
    });
  } catch (e) { throw new GhError(0, "GitHub injoignable"); }
  if (meta) meta.expires = res.headers.get("github-authentication-token-expiration") || meta.expires || null;
  if (!res.ok) {
    let msg = "";
    try { msg = (await res.json()).message || ""; } catch (_) {}
    throw new GhError(res.status, msg.slice(0, 200));
  }
  return res.json();
}

const esc = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const parseExp = s => { const t = s ? Date.parse(s.replace(" UTC", "Z").replace(" ", "T")) : NaN; return isNaN(t) ? null : t; };
const shortDate = (ms, en) => new Date(ms).toLocaleDateString(en ? "en-GB" : "fr-FR", { day: "numeric", month: "long", timeZone: "Europe/Lisbon" });

async function listRepos(env, token, meta) {
  const repos = await gget(env, token, "/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member", meta);
  return repos.filter(r => !r.archived).map(r => ({ full: r.full_name, branch: r.default_branch || "main", pushed: r.pushed_at }));
}

// ---------- Connexion ----------
async function wakeGithubAgents(env, userId, t) {
  await env.DB.prepare("UPDATE agents SET next_run_at = ? WHERE user_id = ? AND (spec LIKE '%github%' OR spec IS NULL) AND status != 'Pause'")
    .bind(t, userId).run();
}

// POST /api/connections/github  { token }
export async function connectGithub(request, env, user) {
  if (!env.TOKEN_KEY) throw new HttpError(503, "La connexion GitHub n'est pas encore configurée côté serveur.");
  const body = await readJson(request, 4096);
  const token = String(body.token || body.key || "").trim().replace(/^(Bearer|token)\s+/i, "").replace(/^["']+|["']+$/g, "");
  if (/^(ghp|gho|ghu|ghs)_/.test(token)) throw new HttpError(400, "C'est un jeton classique, qui ouvre tout ton compte. Crée plutôt un jeton fine-grained en lecture seule (il commence par github_pat_).", "classic_token");
  if (!TOKEN_RE.test(token)) throw new HttpError(400, "Jeton non reconnu. Colle le jeton fine-grained complet, il commence par github_pat_.", "format");

  const meta = {};
  let me, repos;
  try {
    me = await gget(env, token, "/user", meta);
    repos = await listRepos(env, token, meta);
  } catch (e) {
    if (e.status === 401) throw new HttpError(400, "GitHub refuse ce jeton : il est invalide, expiré ou a été supprimé.", "invalid_token");
    throw new HttpError(502, "GitHub ne répond pas pour l'instant. Réessaie dans un instant.", "github_down");
  }
  if (!repos.length) throw new HttpError(400, "Ce jeton n'ouvre aucun dépôt. Dans GitHub, choisis au moins un dépôt dans « Repository access ».", "no_repo");

  // Droits utiles, vérifiés sur le dépôt le plus récent : Actions et Issues sont indispensables
  const r0 = repos[0].full;
  const perms = ["metadata"];
  for (const [id, path, label] of [["actions", `/repos/${r0}/actions/runs?per_page=1`, "Actions"], ["issues", `/repos/${r0}/issues?per_page=1`, "Issues"]]) {
    try { await gget(env, token, path, meta); perms.push(id); }
    catch (e) {
      if (e.status === 403 || e.status === 404) throw new HttpError(400, `Il manque le droit « Read-only » sur ${label} dans ce jeton.`, "missing_" + id);
      throw new HttpError(502, "GitHub ne répond pas pour l'instant. Réessaie dans un instant.", "github_down");
    }
  }
  try { await gget(env, token, `/repos/${r0}/pulls?per_page=1`, meta); perms.push("pull_requests"); } catch (_) {}

  const t = now();
  const account = me.login;
  const sealed = await seal(env, token);
  const scopes = JSON.stringify({ perms, repos: repos.slice(0, 30).map(r => r.full), count: repos.length, expires: parseExp(meta.expires) });
  const existing = await env.DB.prepare("SELECT id FROM connections WHERE user_id = ? AND provider = 'github'").bind(user.id).first();
  if (existing) {
    await env.DB.prepare("UPDATE connections SET account = ?, access_token = ?, scopes = ?, status = 'active', state = '{}', updated_at = ? WHERE id = ?")
      .bind(account, sealed, scopes, t, existing.id).run();
  } else {
    await env.DB.prepare(
      "INSERT INTO connections (id, user_id, provider, account, access_token, scopes, status, state, created_at, updated_at) VALUES (?, ?, 'github', ?, ?, ?, 'active', '{}', ?, ?)"
    ).bind(crypto.randomUUID(), user.id, account, sealed, scopes, t, t).run();
  }
  await wakeGithubAgents(env, user.id, t);
  return json({ ok: true, connection: { account, status: "active", perms, repos: repos.length, expires: parseExp(meta.expires) } });
}

export async function disconnectGithub(env, user) {
  await env.DB.prepare("DELETE FROM connections WHERE user_id = ? AND provider = 'github'").bind(user.id).run();
  await wakeGithubAgents(env, user.id, now());
  return json({ ok: true });
}

export async function githubInfo(env, userId) {
  if (!env.DB) return null;
  const c = await env.DB.prepare("SELECT account, status, scopes FROM connections WHERE user_id = ? AND provider = 'github'").bind(userId).first();
  if (!c) return null;
  let s = {};
  try { s = JSON.parse(c.scopes || "{}"); } catch (_) {}
  return { account: c.account, status: c.status, perms: s.perms || [], repos: s.count || (s.repos || []).length, names: (s.repos || []).slice(0, 10), expires: s.expires || null };
}

// ---------- Agent ----------
// Builds en échec sur la branche principale, nouvelles issues « bug », expiration du jeton
export async function runGithubAgent(env, a, spec, state, t, force, mail, en) {
  const L = (fr, e) => en ? e : fr;
  const c = await env.DB.prepare("SELECT id, access_token, status, scopes, state FROM connections WHERE user_id = ? AND provider = 'github'").bind(a.user_id).first();
  if (!c) return { status: "En attente", situation: L("Prêt · connecte GitHub depuis ton compte pour démarrer", "Ready · connect GitHub from your account to start"), ok: true, waiting: true };
  if (c.status !== "active") return { status: "Alerte", situation: L("Jeton GitHub refusé ou expiré · reconnecte GitHub depuis ton compte", "GitHub token rejected or expired · reconnect GitHub from your account"), ok: false, waiting: true };
  const token = await unseal(env, c.access_token);
  const meta = {};
  try {
    return await reposPass(env, token, meta, c, a, spec, state, t, mail, en, L);
  } catch (e) {
    if (e instanceof GhError && e.status === 401) {
      await env.DB.prepare("UPDATE connections SET status = 'expired', updated_at = ? WHERE id = ?").bind(t, c.id).run();
      return { status: "Alerte", situation: L("Jeton GitHub refusé ou expiré · reconnecte GitHub depuis ton compte", "GitHub token rejected or expired · reconnect GitHub from your account"), ok: false, waiting: true };
    }
    if (e instanceof GhError && e.status === 404 && spec.repo) {
      return { status: "En attente", situation: L(`Le jeton GitHub n'ouvre pas ${spec.repo} · ajoute ce dépôt au jeton puis reconnecte GitHub`, `The GitHub token can't open ${spec.repo} · add this repository to the token, then reconnect GitHub`), ok: false, waiting: true };
    }
    if (e instanceof GhError && e.status === 403) {
      return { status: "En attente", situation: L("Droit de lecture manquant dans le jeton GitHub (Actions, Issues) · reconnecte GitHub avec un jeton complet", "Missing read permission in the GitHub token (Actions, Issues) · reconnect GitHub with a complete token"), ok: false, waiting: true };
    }
    return { status: "En cours", situation: L("GitHub ne répond pas, nouvel essai dans 5 min", "GitHub isn't responding, retrying in 5 min"), ok: false, nextAt: t + 5 * MIN };
  }
}

async function reposPass(env, token, meta, c, a, spec, state, t, mail, en, L) {
  let repos;
  if (spec.repo) {
    const r = await gget(env, token, `/repos/${spec.repo}`, meta);
    repos = [{ full: r.full_name, branch: r.default_branch || "main" }];
  } else {
    repos = (await listRepos(env, token, meta)).slice(0, MAX_REPOS);
  }
  const since = new Date(t - DAY).toISOString();
  const first = !state.lastSeen;
  const lastSeen = state.lastSeen || t;
  const seenRuns = new Set(state.seenRuns || []);
  const failing = [], newFails = [], newBugs = [];
  let openBugs = 0, openPrs = 0;

  for (const r of repos) {
    const runs = ((await gget(env, token, `/repos/${r.full}/actions/runs?per_page=30&branch=${encodeURIComponent(r.branch)}&created=%3E%3D${since.slice(0, 19)}Z`, meta)).workflow_runs || []);
    // Dernier passage connu de chaque workflow sur la branche principale
    const latest = {};
    runs.filter(x => x.status === "completed").forEach(x => { if (!latest[x.workflow_id] || x.run_number > latest[x.workflow_id].run_number) latest[x.workflow_id] = x; });
    Object.values(latest).forEach(x => {
      if (["failure", "timed_out", "startup_failure"].includes(x.conclusion)) {
        failing.push({ repo: r.full, run: x });
        if (!first && !seenRuns.has(x.id)) newFails.push({ repo: r.full, run: x });
      }
    });
    runs.forEach(x => seenRuns.add(x.id));

    const issues = await gget(env, token, `/repos/${r.full}/issues?state=open&per_page=100&sort=created&direction=desc`, meta);
    const realIssues = issues.filter(i => !i.pull_request);
    openPrs += issues.length - realIssues.length;
    const bugs = realIssues.filter(i => (i.labels || []).some(l => /bug|incident|regression|crash/i.test(typeof l === "string" ? l : l.name || "")));
    openBugs += bugs.length;
    if (!first) bugs.filter(i => Date.parse(i.created_at) > lastSeen).slice(0, 5).forEach(i => newBugs.push({ repo: r.full, issue: i }));
  }

  // Le jeton expire bientôt : une seule alerte par jeton, tous agents confondus
  const exp = parseExp(meta.expires);
  let cstate = {};
  try { cstate = JSON.parse(c.state || "{}"); } catch (_) {}
  const expSoon = exp && exp - t < 7 * DAY && cstate.expWarned !== exp;

  const lines = [];
  if (newFails.length) lines.push(L(`<b>${newFails.length} build${newFails.length > 1 ? "s" : ""} en échec sur la branche principale :</b>`, `<b>${newFails.length} failing build${newFails.length > 1 ? "s" : ""} on the main branch:</b>`) + "<br>" +
    newFails.slice(0, 8).map(f => `${esc(f.repo)} · ${esc(f.run.name || "workflow")} · ${esc((f.run.head_commit && f.run.head_commit.message || "").split("\n")[0].slice(0, 80))}${f.run.actor ? " · " + esc(f.run.actor.login) : ""} · <a href="${esc(f.run.html_url)}">${L("voir", "view")}</a>`).join("<br>"));
  if (newBugs.length) lines.push(L(`<b>${newBugs.length} nouvelle${newBugs.length > 1 ? "s" : ""} issue${newBugs.length > 1 ? "s" : ""} « bug » :</b>`, `<b>${newBugs.length} new bug issue${newBugs.length > 1 ? "s" : ""}:</b>`) + "<br>" +
    newBugs.map(b => `${esc(b.repo)} #${b.issue.number} · ${esc(b.issue.title.slice(0, 100))} · <a href="${esc(b.issue.html_url)}">${L("voir", "view")}</a>`).join("<br>"));
  if (expSoon) lines.push(L(`<b>Ton jeton GitHub expire le ${shortDate(exp, en)}.</b> Crée-en un nouveau et reconnecte GitHub dans Nexus pour que tes agents continuent.`, `<b>Your GitHub token expires on ${shortDate(exp, en)}.</b> Create a new one and reconnect GitHub in Nexus so your agents keep working.`));

  let alert = false;
  if (lines.length) {
    lines.unshift(L(`<b>${esc(a.name)}</b> (${a.code}) :`, `<b>${esc(a.name)}</b> (${a.code}):`));
    lines.push(L("Nexus lit GitHub en lecture seule : rien n'est commité, commenté ni fusionné sans toi.", "Nexus reads GitHub read-only: nothing is committed, commented or merged without you."));
    const subject = newFails.length ? L(`Build en échec sur ${newFails[0].repo}`, `Failing build on ${newFails[0].repo}`)
      : newBugs.length ? L(`Nouveau bug signalé sur ${newBugs[0].repo}`, `New bug reported on ${newBugs[0].repo}`)
      : L("Ton jeton GitHub expire bientôt", "Your GitHub token expires soon");
    alert = await mail(subject, lines);
  }
  if (expSoon) { cstate.expWarned = exp; await env.DB.prepare("UPDATE connections SET state = ? WHERE id = ?").bind(JSON.stringify(cstate), c.id).run(); }
  state.lastSeen = t;
  state.seenRuns = [...seenRuns].slice(-300);
  if (exp) {
    const sc = JSON.parse(c.scopes || "{}");
    if (sc.expires !== exp) { sc.expires = exp; await env.DB.prepare("UPDATE connections SET scopes = ? WHERE id = ?").bind(JSON.stringify(sc), c.id).run(); }
  }

  const n = repos.length;
  const where = spec.repo ? repos[0].full : L(`${n} dépôt${n > 1 ? "s" : ""}`, `${n} repo${n !== 1 ? "s" : ""}`);
  const situation = L(
    `${where} · ${failing.length ? `${failing.length} build${failing.length > 1 ? "s" : ""} en échec` : "builds au vert"} · ${openBugs} bug${openBugs > 1 ? "s" : ""} ouvert${openBugs > 1 ? "s" : ""} · ${openPrs} PR ouverte${openPrs > 1 ? "s" : ""}`,
    `${where} · ${failing.length ? `${failing.length} failing build${failing.length !== 1 ? "s" : ""}` : "builds green"} · ${openBugs} open bug${openBugs !== 1 ? "s" : ""} · ${openPrs} open PR${openPrs !== 1 ? "s" : ""}`);
  return { status: failing.length ? "Alerte" : "En cours", situation, ok: !failing.length, alert };
}
