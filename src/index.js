// Nexus — Worker Cloudflare
//   /            → chat (app.html) si connecté, sinon page d'accueil (landing.html)
//   /login       → page de connexion (lien magique)
//   /nexus       → carte des agents (page.html)
//   /api/...     → backend (comptes, chat Claude, missions, agents)
// Les pages sont importées comme texte (règle wrangler) ; les images viennent d'un module texte en base64.
import APP_HTML from "./app.html";
import MAP_HTML from "./page.html";
import LOGIN_HTML from "./login.html";
import PRIVACY_HTML from "./privacy.html";
import COSTS_HTML from "./costs.html";
import LANDING_HTML from "./landing.html";
import { BRIEF_MD } from "./brief.js";
import { NX_JS } from "./nxclient.js";
import { LOGO_WEBP, FAVICON_PNG, TOUCH_ICON_PNG } from "./assets.js";
import { json, error, HttpError, checkSameOrigin, readJson } from "./lib.js";
import { authEnabled, getUser, requestLink, verifyLink, logout } from "./auth.js";
import { chat } from "./chat.js";
import { runDue, runOne, recentRuns } from "./runner.js";
import { costsReport, isAdmin } from "./costs.js";
import { startGmail, gmailCallback, disconnectGmail, gmailInfo, gmailConfigured } from "./gmail.js";
import { connectStripe, disconnectStripe, stripeInfo } from "./stripe.js";
import { connectGithub, disconnectGithub, githubInfo } from "./github.js";
import { connectCloudflare, disconnectCloudflare, cloudflareInfo } from "./cloudflare.js";
import { browserRoute, agentBrowserRuns, startBrowserRun, browserAvailable } from "./browser.js";
export { BrowserRun } from "./browser.js";
import {
  bootstrap, getConversation, renameConversation, deleteConversation,
  launchMission, agentsCsv, getSettings, putSettings, agentActionOne, confirmAgentAction, emailReport, inspectItem
} from "./api.js";

const bytes = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
const ASSETS = {
  "/logo.webp": [bytes(LOGO_WEBP), "image/webp"],
  "/favicon.png": [bytes(FAVICON_PNG), "image/png"],
  "/favicon.ico": [bytes(FAVICON_PNG), "image/png"],
  "/apple-touch-icon.png": [bytes(TOUCH_ICON_PNG), "image/png"]
};

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "SAMEORIGIN"
};
const html = body => new Response(body, {
  headers: { "content-type": "text/html;charset=UTF-8", "cache-control": "no-cache", ...SECURITY_HEADERS }
});

const DEFAULT_SHEET_ID = "18K-kzG22Df7V55aZMhpe_NUpPGWNghBDyR2i_u4Y3Nw";

// Données de démonstration : le Google Sheet public (mode sans connexion)
async function sheetCsv(env) {
  const sheetId = env.SHEET_ID || DEFAULT_SHEET_ID;
  const resp = await fetch(`https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=agents`, {
    headers: { "User-Agent": "Nexus-Worker-Sync/1.0" }, cf: { cacheTtl: 15 }
  });
  if (!resp.ok) return error(502, "Sheet inaccessible");
  const csv = await resp.text();
  if (csv.trim().startsWith("<")) return error(502, "Sheet non public ou onglet 'agents' introuvable");
  return new Response(csv, { headers: { "content-type": "text/csv;charset=UTF-8", "cache-control": "no-store" } });
}

async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;

  const asset = ASSETS[path];
  if (asset) return new Response(asset[0], { headers: { "content-type": asset[1], "cache-control": "public, max-age=86400" } });

  // Adresse officielle : l'ancienne adresse workers.dev renvoie vers APP_URL
  if (env.APP_URL && request.method === "GET" && url.hostname.endsWith(".workers.dev")) {
    return Response.redirect(env.APP_URL.replace(/\/$/, "") + path + url.search, 301);
  }
  if (path === "/confidentialite" || path === "/privacy") return html(PRIVACY_HTML);
  if (path === "/nx.js") return new Response(NX_JS, {
    headers: { "content-type": "application/javascript;charset=UTF-8", "cache-control": "public, max-age=300", ...SECURITY_HEADERS }
  });
  // Fiche de Nexus pour les assistants IA (même texte que la pluie de la page d'accueil)
  if (path === "/llms.txt") return new Response(BRIEF_MD + "\n", {
    headers: { "content-type": "text/markdown;charset=UTF-8", "cache-control": "public, max-age=3600", ...SECURITY_HEADERS }
  });

  const auth = authEnabled(env);
  const user = auth ? await getUser(request, env) : null;

  // ---------- Pages ----------
  if (path === "/login") return user ? Response.redirect(url.origin + "/", 302) : html(LOGIN_HTML);
  if (path === "/auth/verify") return auth ? verifyLink(request, env) : Response.redirect(url.origin + "/", 302);
  if (path === "/auth/google/start") return user ? startGmail(request, env) : Response.redirect(url.origin + "/login", 302);
  if (path === "/auth/google/callback") return gmailCallback(request, env, user);
  if (path === "/couts") {
    if (!auth) return Response.redirect(url.origin + "/", 302);
    if (!user) return Response.redirect(url.origin + "/login", 302);
    if (!isAdmin(env, user)) return Response.redirect(url.origin + "/", 302);
    return html(COSTS_HTML);
  }
  if (path === "/nexus" || path === "/nexus/") {
    if (auth && !user) return Response.redirect(url.origin + "/login", 302);
    return html(MAP_HTML);
  }
  if (path === "/accueil") return html(LANDING_HTML);
  if (!path.startsWith("/api/")) {
    if (auth && !user) return path === "/" ? html(LANDING_HTML) : html(LOGIN_HTML);
    return html(APP_HTML);
  }

  // ---------- API ----------
  checkSameOrigin(request);

  if (path === "/api/me") {
    return json({
      auth, user: user ? { email: user.email, name: user.name, plan: user.plan, lang: user.lang || "fr", admin: isAdmin(env, user) } : null, ai: Boolean(env.ANTHROPIC_API_KEY),
      gmail: user ? { available: gmailConfigured(env), connection: await gmailInfo(env, user.id) } : null,
      stripe: user ? { available: Boolean(env.TOKEN_KEY), connection: await stripeInfo(env, user.id) } : null,
      github: user ? { available: Boolean(env.TOKEN_KEY), connection: await githubInfo(env, user.id) } : null,
      cloudflare: user ? { available: Boolean(env.TOKEN_KEY), connection: await cloudflareInfo(env, user.id) } : null,
      browser: user ? { available: browserAvailable(env) } : null
    });
  }
  if (path === "/api/auth/request" && request.method === "POST") {
    if (!auth) throw new HttpError(503, "La connexion n'est pas encore activée.");
    return requestLink(request, env);
  }
  if (path === "/api/auth/logout" && request.method === "POST") return logout(request, env);

  // Mode démonstration : seule la carte lit le Google Sheet
  if (!auth) {
    if (path === "/api/agents") return sheetCsv(env);
    throw new HttpError(503, "Le backend n'est pas encore activé.", "demo");
  }
  if (!user) throw new HttpError(401, "Connexion requise", "unauthenticated");

  if (path === "/api/bootstrap") return bootstrap(env, user);
  if (path === "/api/prefs" && request.method === "POST") {
    const body = await readJson(request, 1024);
    const lang = body.lang === "en" ? "en" : "fr";
    await env.DB.prepare("UPDATE users SET lang = ? WHERE id = ?").bind(lang, user.id).run();
    return json({ ok: true, lang });
  }
  if (path === "/api/chat" && request.method === "POST") return chat(request, env, user, ctx);
  if (path === "/api/missions" && request.method === "POST") return launchMission(request, env, user);
  if (path === "/api/agents") return agentsCsv(env, user);
  if (path === "/api/costs") {
    if (!isAdmin(env, user)) throw new HttpError(403, "Réservé à l'administrateur");
    return json(await costsReport(env, user));
  }
  if (path === "/api/connections/gmail" && request.method === "DELETE") return disconnectGmail(env, user);
  if (path === "/api/connections/stripe" && request.method === "POST") return connectStripe(request, env, user);
  if (path === "/api/connections/stripe" && request.method === "DELETE") return disconnectStripe(env, user);
  if (path === "/api/connections/github" && request.method === "POST") return connectGithub(request, env, user);
  if (path === "/api/connections/github" && request.method === "DELETE") return disconnectGithub(env, user);
  if (path === "/api/connections/cloudflare" && request.method === "POST") return connectCloudflare(request, env, user);
  if (path === "/api/connections/cloudflare" && request.method === "DELETE") return disconnectCloudflare(env, user);
  if (path.startsWith("/api/browser/")) return browserRoute(request, env, user, path);

  let m = path.match(/^\/api\/conversations\/([0-9a-f-]{36})$/);
  if (m) {
    if (request.method === "GET") return getConversation(env, user, m[1]);
    if (request.method === "PATCH") return renameConversation(request, env, user, m[1]);
    if (request.method === "DELETE") return deleteConversation(env, user, m[1]);
  }
  if (path === "/api/agents/actions" && request.method === "POST") return confirmAgentAction(request, env, user);
  if (path === "/api/reports/email" && request.method === "POST") return emailReport(request, env, user);
  if (path === "/api/inspect" && request.method === "POST") return inspectItem(request, env, user);
  m = path.match(/^\/api\/agents\/(AG-\d{2,4})\/(pause|resume)$/);
  if (m && request.method === "POST") return agentActionOne(env, user, m[1], m[2]);
  m = path.match(/^\/api\/agents\/(AG-\d{2,4})$/);
  if (m && request.method === "DELETE") return agentActionOne(env, user, m[1], "delete");
  m = path.match(/^\/api\/agents\/(AG-\d{2,4})\/(run|runs)$/);
  if (m) {
    if (m[2] === "run" && request.method === "POST") {
      // Agent navigateur : « Lancer maintenant » relance sa tâche dans le navigateur
      const ag = await env.DB.prepare("SELECT id, code, status, spec, mission FROM agents WHERE user_id = ? AND code = ?").bind(user.id, m[1]).first();
      let spec = null;
      try { spec = ag && ag.spec ? JSON.parse(ag.spec) : null; } catch (_) {}
      if (ag && spec && spec.type === "browser") {
        const last = await env.DB.prepare("SELECT task, url FROM browser_runs WHERE agent_id = ? ORDER BY created_at DESC LIMIT 1").bind(ag.id).first();
        // La mission de l'agent est sa tâche (modifiable dans Personnaliser ou depuis la discussion)
        const task = spec.default ? (last && last.task) : (ag.mission || spec.task || (last && last.task));
        if (!task) throw new HttpError(400, "Pas encore de tâche pour cet agent : demande-la à Nexus dans la discussion.", "no_task");
        const r = await startBrowserRun(env, user, { task, url: spec.url || (last && last.url), agent: ag });
        return json({ code: ag.code, type: "browser", browserRun: r.runId });
      }
      const r = await runOne(env, user.id, m[1]);
      if (!r) throw new HttpError(404, "Agent introuvable");
      if (r.paused) throw new HttpError(409, "Cet agent est en pause : reprends-le pour lancer un passage.", "paused");
      return json(r);
    }
    if (m[2] === "runs") return json({ runs: await recentRuns(env, user.id, m[1]) });
  }
  m = path.match(/^\/api\/agents\/(AG-\d{2,4})\/browser$/);
  if (m) return agentBrowserRuns(env, user, m[1]);
  m = path.match(/^\/api\/agents\/(AG-\d{2,4})\/settings$/);
  if (m) {
    if (request.method === "GET") return getSettings(env, user, m[1]);
    if (request.method === "PUT") return putSettings(request, env, user, m[1]);
  }
  throw new HttpError(404, "Introuvable");
}

export default {
  // Toutes les minutes : passage des agents dont c'est le tour
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDue(env).catch(e => console.error("cron", e && e.stack || e)));
  },
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx);
    } catch (e) {
      if (e instanceof HttpError) return error(e.status, e.message, e.code);
      console.error(e && e.stack || e);
      return error(500, "Erreur interne");
    }
  }
};
