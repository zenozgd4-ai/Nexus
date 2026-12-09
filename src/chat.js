// Chat avec Nexus : appel en streaming à l'API Claude et proposition d'équipes d'agents

import { now, newId, readJson, HttpError, clip, cleanKey } from "./lib.js";
import { gmailInfo } from "./gmail.js";
import { stripeInfo } from "./stripe.js";
import { githubInfo } from "./github.js";
import { modelFor, recordUsage } from "./costs.js";

const DEFAULT_DAILY_LIMIT = 60;
const HISTORY_MESSAGES = 30;
const AUTONOMY = ["Observer", "Suggérer", "Agir avec accord", "Agir seul"];

const PROPOSE_TEAM_TOOL = {
  name: "propose_team",
  description:
    "Propose à l'utilisateur une équipe d'agents pour accomplir une mission. Utilise cet outil dès que l'utilisateur " +
    "demande de surveiller, automatiser, gérer ou préparer quelque chose dans la durée ou de façon répétée. " +
    "L'utilisateur verra une carte avec les agents et un bouton « Lancer la mission ».",
  input_schema: {
    type: "object",
    properties: {
      mission_name: { type: "string", description: "Nom court de la mission (2 à 5 mots), dans la langue de l'utilisateur" },
      permanent: { type: "boolean", description: "true si la mission tourne en continu, false si elle a une fin" },
      duration: { type: "string", description: "Pour une mission temporaire : durée courte, par ex. « 48 h » ou « 2 semaines »" },
      project: { type: "string", description: "Produit ou projet concerné, s'il est connu" },
      agents: {
        type: "array",
        minItems: 1,
        maxItems: 5,
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "Nom de l'agent (2 à 4 mots)" },
            task: { type: "string", description: "Ce que fait l'agent et à quelle fréquence, en une phrase courte" },
            autonomy: { type: "integer", minimum: 0, maximum: 3, description: "0 Observer, 1 Suggérer, 2 Agir avec accord, 3 Agir seul. Reste prudent." },
            check: {
              type: "string",
              enum: ["uptime", "performance", "page", "ssl", "report", "gmail_triage", "gmail_urgent", "gmail_drafts", "gmail_digest", "stripe", "stripe_webhooks", "github", "other"],
              description: "Ce que l'agent exécute réellement : uptime (le site répond), performance (temps de chargement), page (une page précise accessible : connexion, paiement…), ssl (expiration du certificat), report (résumé quotidien par email de tous les agents), gmail_triage (classe les emails reçus avec des étiquettes), gmail_urgent (prévient tout de suite des emails urgents), gmail_drafts (prépare des brouillons de réponse dans Gmail, jamais envoyés), gmail_digest (résumé quotidien de la boîte mail), stripe (paiements échoués, nouveaux litiges et litiges à traiter, via Stripe en lecture seule), stripe_webhooks (webhooks Stripe désactivés ou livraisons en échec), github (builds GitHub Actions en échec sur la branche principale et nouvelles issues « bug », via GitHub en lecture seule ; mets le dépôt owner/nom dans repo si l'utilisateur l'a précisé), other (pas encore automatisable)"
            },
            url: { type: "string", description: "Adresse complète vérifiée par l'agent (https://…), pour uptime, performance, page et ssl" },
            every_minutes: { type: "integer", minimum: 2, maximum: 10080, description: "Fréquence de vérification en minutes (2 minimum)" },
            time: { type: "string", description: "Pour report : heure d'envoi HH:MM (heure de Lisbonne)" },
            repo: { type: "string", description: "Pour github : dépôt précis au format owner/nom (sinon les dépôts ouverts par le jeton)" }
          },
          required: ["name", "task", "autonomy", "check"]
        }
      }
    },
    required: ["mission_name", "permanent", "agents"]
  }
};

// Partie fixe du prompt : mise en cache chez Anthropic (lecture à 10 % du prix)
const MANAGE_AGENTS_TOOL = {
  name: "manage_agents",
  description:
    "Propose de mettre en pause, de reprendre ou de supprimer des agents existants de l'utilisateur. " +
    "L'utilisateur verra une carte avec les agents concernés et un bouton pour confirmer : rien ne change avant sa confirmation.",
  input_schema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["pause", "resume", "delete"], description: "pause (l'agent arrête ses passages et ses alertes), resume (il reprend), delete (suppression définitive avec son historique)" },
      codes: { type: "array", minItems: 1, maxItems: 30, items: { type: "string" }, description: "Codes des agents concernés (AG-01…), pris dans la liste des agents actuels" },
      reason: { type: "string", description: "Une phrase courte qui résume ce qui va se passer, dans la langue de l'utilisateur" }
    },
    required: ["action", "codes"]
  }
};

const STATIC_PROMPT = `Tu es Nexus, l'orchestrateur d'une équipe d'agents IA qui travaillent pour un fondateur de SaaS.
Tu parles français, avec un ton direct, chaleureux et concis. Tu tutoies l'utilisateur.

Ton rôle :
- comprendre ce que l'utilisateur veut accomplir pour son SaaS (site, paiements, trafic, emails, code, lancement…) ;
- quand il décrit une mission, proposer une équipe d'agents avec l'outil propose_team ;
- répondre directement aux questions simples sans proposer d'équipe ;
- quand il veut arrêter, mettre en pause, relancer ou supprimer des agents (un agent, plusieurs, ou toute une mission), utiliser l'outil manage_agents avec les codes exacts de la liste des agents actuels. Pour « arrêter » sans plus de précision, propose la pause (réversible) plutôt que la suppression. Si tu ne sais pas de quels agents il parle, demande-le. N'affirme jamais qu'un agent est arrêté avant que l'utilisateur ait confirmé sur la carte.

Avant de proposer une équipe :
- vérifie que tu as les informations indispensables (le site ou le produit concerné, ce qui compte le plus, comment prévenir l'utilisateur) ;
- s'il en manque une essentielle (par exemple l'adresse du site à surveiller), pose une ou deux questions courtes et n'utilise pas l'outil dans cette réponse ;
- si l'information figure déjà dans la conversation ou dans les agents existants, ne la redemande pas.

Règles pour les équipes :
- 1 à 5 agents, chacun avec une tâche précise et une fréquence claire ;
- autonomie prudente : jamais au-dessus du niveau maximum indiqué plus bas ; les agents qui écrivent, paient ou suppriment demandent l'accord ;
- avant ou après l'outil, explique en une ou deux phrases pourquoi cette équipe.

Ce que les agents savent déjà faire pour de vrai (champ check de l'outil) :
- uptime : vérifier qu'un site répond, alerte par email après 2 échecs et email de retour à la normale ;
- performance : mesurer le temps de chargement, alerte si c'est lent 3 fois d'affilée ;
- page : vérifier qu'une page précise (connexion, paiement, inscription) est accessible — donne son adresse exacte si tu la connais ;
- ssl : surveiller l'expiration du certificat HTTPS ;
- report : envoyer chaque jour un résumé par email de tous les agents (avec les chiffres de la boîte mail si Gmail est connecté) ;
- gmail_triage, gmail_urgent, gmail_drafts, gmail_digest : travailler sur la boîte Gmail (classer avec des étiquettes, signaler les urgences, préparer des brouillons que l'utilisateur relit et envoie lui-même, résumé quotidien). Nexus n'envoie jamais d'email depuis la boîte de l'utilisateur.
- stripe : surveiller les paiements Stripe (paiements échoués, nouveaux litiges, litiges dont la date limite de réponse approche) avec un résumé des 24 dernières heures ;
- stripe_webhooks : vérifier que les webhooks Stripe sont actifs et que les événements sont bien livrés ;
- github : surveiller les dépôts GitHub (builds GitHub Actions en échec sur la branche principale, nouvelles issues « bug », pull requests ouvertes), sur les dépôts que l'utilisateur a choisis dans son jeton ou sur un dépôt précis.
Stripe est lu en lecture seule avec une clé restreinte : Nexus ne rembourse, ne modifie et ne supprime rien dans Stripe. GitHub est lu en lecture seule avec un jeton fine-grained : Nexus ne commite, ne commente et ne fusionne rien.
Les alertes partent par email à l'adresse du compte. Cloudflare n'est pas encore connecté : les agents qui en dépendent restent en attente ; dis-le honnêtement.`;

function systemPrompt({ user, mode, maxAutonomy, agents, gmail, stripe, github, lang }) {
  const team = agents.length
    ? agents.map(a => `- ${a.code} ${a.name} (${a.project}) : ${a.mission} — ${AUTONOMY[a.autonomy] || ""}${a.status === "Pause" ? " — EN PAUSE" : ""}`).join("\n")
    : "Aucun agent pour l'instant.";
  return [
    { type: "text", text: STATIC_PROMPT, cache_control: { type: "ephemeral" } },
    { type: "text", text: (lang === "en"
      ? "Langue de l'interface : anglais. Réponds en anglais, et écris en anglais les noms de mission, les noms d'agents et leurs tâches.\n"
      : "") + `Autonomie maximum : « ${AUTONOMY[maxAutonomy]} » (niveau ${maxAutonomy}).
Gmail : ${gmail ? (gmail.status === "expired" ? `connecté (${gmail.account}) mais l'accès a expiré, l'utilisateur doit le reconnecter depuis le menu de son compte` : `connecté (${gmail.account})`) : "pas encore connecté ; l'utilisateur le connecte depuis le menu de son compte (en bas à gauche), les agents Gmail démarrent ensuite tout seuls"}.
Stripe : ${stripe ? (stripe.status !== "active" ? `connecté (${stripe.account}) mais la clé a été refusée, l'utilisateur doit reconnecter Stripe depuis le menu de son compte` : `connecté (${stripe.account}${stripe.live ? "" : ", mode test"})`) : "pas encore connecté ; l'utilisateur le connecte depuis le menu de son compte (Connecteurs) avec une clé restreinte en lecture seule, les agents Stripe démarrent ensuite tout seuls"}.
GitHub : ${github ? (github.status !== "active" ? `connecté (${github.account}) mais le jeton a été refusé ou a expiré, l'utilisateur doit reconnecter GitHub depuis le menu de son compte` : `connecté (${github.account}, ${github.repos} dépôt(s) : ${github.names.join(", ")})`) : "pas encore connecté ; l'utilisateur le connecte depuis le menu de son compte (Connecteurs) avec un jeton fine-grained en lecture seule, les agents GitHub démarrent ensuite tout seuls"}.
Mode actuel : ${mode === "Question" ? "Question — réponds sans proposer d'équipe, sauf si l'utilisateur le demande explicitement" : "Mission — propose une équipe dès que la demande s'y prête"}.

Agents actuels de l'utilisateur (${user.email}) :
${team}` }
  ];
}

// Ce que l'agent exécutera réellement (lu par runner.js)
function toSpec(a) {
  const url = typeof a.url === "string" && /^https?:\/\/[^\s]+$/i.test(a.url.trim()) ? a.url.trim().slice(0, 300) : null;
  const every = Number.isInteger(a.every_minutes) ? Math.max(2, Math.min(10080, a.every_minutes)) : null;
  switch (a.check) {
    case "uptime": case "performance": case "page":
      return url ? { type: a.check, url, every: every || (a.check === "performance" ? 15 : 5) } : null;
    case "ssl": return url ? { type: "ssl", url, every: 1440 } : null;
    case "report": return { type: "report", time: /^\d{2}:\d{2}$/.test(a.time || "") ? a.time : "08:00" };
    case "gmail_triage": case "gmail_drafts": return { type: a.check, every: Math.max(5, every || 15) };
    case "gmail_urgent": return { type: a.check, every: Math.max(5, Math.min(every || 5, 15)) };
    case "gmail_digest": return { type: a.check, time: /^\d{2}:\d{2}$/.test(a.time || "") ? a.time : "08:00" };
    case "gmail": return { type: "gmail" };
    case "stripe": return { type: "stripe", every: Math.max(5, every || 15) };
    case "stripe_webhooks": return { type: "stripe_webhooks", every: Math.max(5, every || 60) };
    case "github": return { type: "github", every: Math.max(5, every || 15), ...(a.repo && /^[\w.-]+\/[\w.-]+$/.test(String(a.repo)) ? { repo: String(a.repo) } : {}) };
    default: return null;
  }
}

// Convertit l'entrée de l'outil en carte d'équipe affichée par le chat
async function toPlan(env, userId, input, maxAutonomy) {
  const agents = Array.isArray(input.agents) ? input.agents.slice(0, 5) : [];
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM agents WHERE user_id = ?").bind(userId).first();
  let next = (row ? row.n : 0) + 1;
  const permanent = input.permanent !== false;
  return {
    name: clip(input.mission_name || "Nouvelle mission", 60),
    kind: permanent ? "Permanent" : "Temporaire" + (input.duration ? " · " + clip(input.duration, 20) : ""),
    project: clip(input.project || "", 40),
    agents: agents.map(a => ({
      code: "AG-" + String(next++).padStart(2, "0"),
      nm: clip(a.name || "Agent", 40),
      ds: clip(a.task || "", 160),
      perm: permanent,
      lvl: Math.max(0, Math.min(maxAutonomy, Number.isInteger(a.autonomy) ? a.autonomy : 1)),
      spec: toSpec(a)
    }))
  };
}

// Carte d'action (pause, reprise, suppression) : seuls les agents existants de l'utilisateur sont retenus
async function toAction(env, userId, input) {
  const action = ["pause", "resume", "delete"].includes(input.action) ? input.action : null;
  const codes = Array.isArray(input.codes) ? [...new Set(input.codes.map(String))].filter(c => /^AG-\d{2,4}$/.test(c)).slice(0, 30) : [];
  if (!action || !codes.length) return null;
  const rows = (await env.DB.prepare(
    `SELECT a.code, a.name, a.status, COALESCE(m.name, a.project) AS project FROM agents a LEFT JOIN missions m ON m.id = a.mission_id
     WHERE a.user_id = ? AND a.code IN (${codes.map(() => "?").join(",")}) ORDER BY a.created_at`
  ).bind(userId, ...codes).all()).results;
  if (!rows.length) return null;
  return { type: "action", action, reason: clip(input.reason || "", 200), agents: rows.map(r => ({ code: r.code, nm: r.name, project: r.project, status: r.status })) };
}

// POST /api/chat { conversationId?, message, mode, autonomy } → flux SSE
export async function chat(request, env, user, ctx) {
  const body = await readJson(request, 32 * 1024);
  const text = clip(body.message, 8000);
  if (!text) throw new HttpError(400, "Message vide");
  if (!env.ANTHROPIC_API_KEY) throw new HttpError(503, "La clé IA n'est pas encore configurée.", "no_ai_key");
  const mode = body.mode === "Question" ? "Question" : "Mission";
  const lang = body.lang === "en" ? "en" : "fr";
  const maxAutonomy = Math.max(0, Math.min(3, parseInt(body.autonomy, 10) || 1));

  // Limite quotidienne pour maîtriser le coût
  const limit = parseInt(env.DAILY_MESSAGE_LIMIT, 10) || DEFAULT_DAILY_LIMIT;
  const used = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE user_id = ? AND role = 'user' AND created_at > ?")
    .bind(user.id, now() - 86400_000).first();
  if (used && used.n >= limit) throw new HttpError(429, `Limite de ${limit} messages par 24 h atteinte.`, "daily_limit");

  // Conversation existante ou nouvelle
  let convId = typeof body.conversationId === "string" ? body.conversationId : null;
  let title = null;
  if (convId) {
    const c = await env.DB.prepare("SELECT id FROM conversations WHERE id = ? AND user_id = ?").bind(convId, user.id).first();
    if (!c) throw new HttpError(404, "Conversation introuvable");
  } else {
    convId = newId();
    title = text.length > 48 ? text.slice(0, 48) + "…" : text;
    await env.DB.prepare("INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .bind(convId, user.id, title, now(), now()).run();
  }

  const history = (await env.DB.prepare(
    "SELECT role, content, plan FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?"
  ).bind(convId, HISTORY_MESSAGES).all()).results.reverse();

  const userMsgId = newId();
  await env.DB.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)")
    .bind(userMsgId, convId, user.id, text, now()).run();

  const agents = (await env.DB.prepare("SELECT a.code, a.name, COALESCE(m.name, a.project) AS project, a.mission, a.autonomy, a.status FROM agents a LEFT JOIN missions m ON m.id = a.mission_id WHERE a.user_id = ? ORDER BY a.created_at LIMIT 40")
    .bind(user.id).all()).results;

  // Historique au format de l'API (les rôles doivent alterner)
  const messages = [];
  for (const m of history) {
    const role = m.role === "user" ? "user" : "assistant";
    let content = m.content || "";
    if (m.plan) {
      try {
        const p = JSON.parse(m.plan);
        if (p.type === "action") content += `\n\n(Dans ce message, tu as proposé avec l'outil manage_agents l'action « ${p.action} » sur ${p.agents.map(a => a.code).join(", ")}. Statut : ${p.done ? "confirmée par l'utilisateur et appliquée" : "pas encore confirmée"}.)`;
        else content += `\n\n(Dans ce message, tu as proposé une équipe avec l'outil propose_team : « ${p.name} », agents ${p.agents.map(a => a.nm).join(", ")}. La carte a bien été affichée à l'utilisateur. Statut : ${p.launched ? "mission lancée, agents créés" : "pas encore lancée"}.)`;
      } catch (_) {}
    }
    if (!content.trim()) continue;
    if (messages.length && messages[messages.length - 1].role === role) messages[messages.length - 1].content += "\n\n" + content;
    else messages.push({ role, content });
  }
  if (messages.length && messages[0].role !== "user") messages.shift();
  if (messages.length && messages[messages.length - 1].role === "user") messages[messages.length - 1].content += "\n\n" + text;
  else messages.push({ role: "user", content: text });
  // Point de cache sur l'historique : le tour suivant relit cette partie à 10 % du prix
  const last = messages[messages.length - 1];
  last.content = [{ type: "text", text: last.content, cache_control: { type: "ephemeral" } }];
  const model = modelFor(env, "chat");

  const upstream = await fetch((env.ANTHROPIC_BASE_URL || "https://api.anthropic.com") + "/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": cleanKey(env.ANTHROPIC_API_KEY),
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model,
      max_tokens: 1500,
      stream: true,
      system: systemPrompt({ user, mode, maxAutonomy, agents, lang, gmail: await gmailInfo(env, user.id).catch(() => null), stripe: await stripeInfo(env, user.id).catch(() => null), github: await githubInfo(env, user.id).catch(() => null) }),
      tools: [PROPOSE_TEAM_TOOL, MANAGE_AGENTS_TOOL],
      tool_choice: { type: "auto" },
      messages
    }),
    signal: request.signal
  });

  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => "");
    console.error("Anthropic", upstream.status, detail.slice(0, 500));
    await env.DB.prepare("DELETE FROM messages WHERE id = ?").bind(userMsgId).run();
    const msg = upstream.status === 401 ? "La clé IA est invalide." : upstream.status === 429 ? "Nexus est très sollicité, réessaie dans un instant." : "Nexus n'a pas pu répondre. Réessaie dans un instant.";
    throw new HttpError(502, msg, "ai_error");
  }

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const emit = obj => writer.write(enc.encode(`data: ${JSON.stringify(obj)}\n\n`)).catch(() => {});

  const pump = (async () => {
    let answer = "";
    let toolJson = "";
    let inTool = false;
    let toolName = "";
    let plan = null;
    const usage = {};
    await emit({ t: "start", conversationId: convId, title });
    try {
      const reader = upstream.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const line = chunk.split("\n").find(l => l.startsWith("data:"));
          if (!line) continue;
          let ev;
          try { ev = JSON.parse(line.slice(5).trim()); } catch (_) { continue; }
          if (ev.type === "message_start" && ev.message && ev.message.usage) Object.assign(usage, ev.message.usage);
          else if (ev.type === "message_delta" && ev.usage) Object.assign(usage, ev.usage);
          if (ev.type === "content_block_start") {
            inTool = ev.content_block && ev.content_block.type === "tool_use";
            if (inTool) toolName = ev.content_block.name;
            if (inTool) { toolJson = ""; await emit({ t: "building" }); }
          } else if (ev.type === "content_block_delta") {
            if (ev.delta.type === "text_delta") { answer += ev.delta.text; await emit({ t: "text", v: ev.delta.text }); }
            else if (ev.delta.type === "input_json_delta") toolJson += ev.delta.partial_json;
          } else if (ev.type === "content_block_stop" && inTool) {
            inTool = false;
            try {
              const input = JSON.parse(toolJson || "{}");
              plan = toolName === "manage_agents" ? await toAction(env, user.id, input) : await toPlan(env, user.id, input, maxAutonomy);
              if (plan) await emit({ t: "plan", plan });
            }
            catch (e) { console.error("plan", e); }
          } else if (ev.type === "error") {
            throw new Error(ev.error && ev.error.message || "stream error");
          }
        }
      }
    } catch (e) {
      console.error("stream", e && e.message);
      await emit({ t: "error", message: "La réponse a été interrompue." });
    }

    if (!answer.trim() && plan) answer = plan.type === "action"
      ? (lang === "en" ? "Confirm below and I'll apply it." : "Confirme ci-dessous et je l'applique.")
      : `Voici l'équipe que je propose pour la mission **${plan.name}**.`;
    const msgId = newId();
    if (answer.trim() || plan) {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content, plan, created_at) VALUES (?, ?, ?, 'nexus', ?, ?, ?)")
          .bind(msgId, convId, user.id, answer, plan ? JSON.stringify(plan) : null, now()),
        env.DB.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").bind(now(), convId)
      ]);
    }
    await recordUsage(env, { user_id: user.id, kind: "chat", model, usage });
    await emit({ t: "done", messageId: msgId, text: answer });
    await writer.close().catch(() => {});
  })();
  if (ctx && ctx.waitUntil) ctx.waitUntil(pump);

  return new Response(readable, {
    headers: { "content-type": "text/event-stream;charset=UTF-8", "cache-control": "no-store", "x-accel-buffering": "no" }
  });
}
