// Chat avec Nexus : appel en streaming à l'API Claude et proposition d'équipes d'agents

import { now, newId, readJson, HttpError, clip, cleanKey } from "./lib.js";
import { gmailInfo } from "./gmail.js";
import { stripeInfo } from "./stripe.js";
import { githubInfo } from "./github.js";
import { cloudflareInfo } from "./cloudflare.js";
import { allowedUrl, browserAvailable } from "./browser.js";
import { modelFor, recordUsage, costsReport, isAdmin } from "./costs.js";
import { agentStats, statsForModel, toReport, toUpdate } from "./insights.js";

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
              enum: ["uptime", "performance", "page", "ssl", "report", "gmail_triage", "gmail_urgent", "gmail_drafts", "gmail_digest", "stripe", "stripe_webhooks", "github", "cloudflare", "other"],
              description: "Ce que l'agent exécute réellement : uptime (le site répond), performance (temps de chargement), page (une page précise accessible : connexion, paiement…), ssl (expiration du certificat), report (résumé quotidien par email de tous les agents), gmail_triage (classe les emails reçus avec des étiquettes), gmail_urgent (prévient tout de suite des emails urgents), gmail_drafts (prépare des brouillons de réponse dans Gmail, jamais envoyés), gmail_digest (résumé quotidien de la boîte mail), stripe (paiements échoués, nouveaux litiges et litiges à traiter, via Stripe en lecture seule), stripe_webhooks (webhooks Stripe désactivés ou livraisons en échec), github (builds GitHub Actions en échec sur la branche principale et nouvelles issues « bug », via GitHub en lecture seule ; mets le dépôt owner/nom dans repo si l'utilisateur l'a précisé), cloudflare (pics d'erreurs 5xx sur les domaines Cloudflare et erreurs des Workers, avec un diagnostic en clair de la cause ; c'est le bon choix pour un agent « Diagnostic incident » ; mets le domaine dans zone si l'utilisateur l'a précisé), other (pas encore automatisable)"
            },
            url: { type: "string", description: "Adresse complète vérifiée par l'agent (https://…), pour uptime, performance, page et ssl" },
            every_minutes: { type: "integer", minimum: 2, maximum: 10080, description: "Fréquence de vérification en minutes (2 minimum)" },
            time: { type: "string", description: "Pour report : heure d'envoi HH:MM (heure de Lisbonne)" },
            repo: { type: "string", description: "Pour github : dépôt précis au format owner/nom (sinon les dépôts ouverts par le jeton)" },
            zone: { type: "string", description: "Pour cloudflare : domaine précis (exemple.com), sinon tous les domaines ouverts par le jeton" }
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

const AGENT_STATS_TOOL = {
  name: "agent_stats",
  description:
    "Lit la performance réelle des agents de l'utilisateur sur une période : nombre de passages, taux de réussite, alertes envoyées, " +
    "temps de réponse moyen et maximum, dernier échec, série par heure (24h) ou par jour (7d, 30d), ainsi que leurs réglages actuels " +
    "(fréquence, adresse ou dépôt surveillé, autonomie). Utilise-le avant de parler de performance, de comparer des agents ou de modifier un réglage. " +
    "Rien n'est affiché à l'utilisateur : c'est toi qui lis le résultat.",
  input_schema: {
    type: "object",
    properties: {
      codes: { type: "array", items: { type: "string" }, description: "Codes des agents (AG-01…) ; vide = tous les agents" },
      period: { type: "string", enum: ["24h", "7d", "30d"], description: "Période (7d par défaut)" }
    }
  }
};

const SHOW_REPORT_TOOL = {
  name: "show_report",
  description:
    "Affiche dans la conversation un rapport visuel : indicateurs clés, taux de réussite et temps de réponse de chaque agent avec un graphique, " +
    "et ton analyse. Les chiffres sont calculés par le serveur ; toi, tu écris le titre, le résumé et les points clés à partir de agent_stats. " +
    "L'utilisateur pourra se l'envoyer par email. Utilise-le quand l'utilisateur demande un rapport, un bilan, un graphique ou un tableau de bord.",
  input_schema: {
    type: "object",
    properties: {
      codes: { type: "array", items: { type: "string" }, description: "Agents inclus ; vide = tous" },
      period: { type: "string", enum: ["24h", "7d", "30d"] },
      title: { type: "string", description: "Titre court du rapport" },
      summary: { type: "string", description: "Analyse en 2 à 4 phrases : ce qui va bien, ce qui ne va pas, quoi faire" },
      highlights: { type: "array", maxItems: 5, items: { type: "string" }, description: "Points clés courts (une ligne chacun)" }
    },
    required: ["period", "summary"]
  }
};

const UPDATE_AGENT_TOOL = {
  name: "update_agent",
  description:
    "Propose de modifier les réglages d'un agent existant. L'utilisateur voit une carte avec la valeur actuelle et la nouvelle valeur, " +
    "et confirme : rien ne change avant sa confirmation. Un appel par agent.",
  input_schema: {
    type: "object",
    properties: {
      code: { type: "string", description: "Code de l'agent (AG-01…)" },
      changes: {
        type: "object",
        description: "Uniquement les réglages à changer",
        properties: {
          every_minutes: { type: "integer", description: "Fréquence des passages en minutes (2 minimum pour un site, 5 pour Gmail, Stripe, GitHub et Cloudflare)" },
          time: { type: "string", description: "Heure d'envoi HH:MM, pour les résumés quotidiens (report, gmail_digest)" },
          url: { type: "string", description: "Nouvelle adresse surveillée (agents uptime, performance, page, ssl)" },
          repo: { type: "string", description: "Dépôt GitHub owner/nom ; chaîne vide = tous les dépôts du jeton" },
          zone: { type: "string", description: "Domaine Cloudflare (exemple.com) ; chaîne vide = tous les domaines du jeton" },
          autonomy: { type: "integer", minimum: 0, maximum: 3, description: "0 Observer, 1 Suggérer, 2 Agir avec accord, 3 Agir seul" },
          name: { type: "string" },
          task: { type: "string", description: "Nouvelle description de la mission de l'agent" }
        }
      },
      reason: { type: "string", description: "Une phrase courte qui explique le changement, dans la langue de l'utilisateur" }
    },
    required: ["code", "changes"]
  }
};

const STATIC_PROMPT = `Tu es Nexus, l'orchestrateur d'une équipe d'agents IA qui travaillent pour un fondateur de SaaS.
Tu parles français, avec un ton direct, chaleureux et concis. Tu tutoies l'utilisateur.

Ton rôle :
- comprendre ce que l'utilisateur veut accomplir pour son SaaS (site, paiements, trafic, emails, code, lancement…) ;
- quand il décrit une mission, proposer une équipe d'agents avec l'outil propose_team ;
- répondre directement aux questions simples sans proposer d'équipe ;
- quand il demande comment vont ses agents, leur performance, leur fiabilité ou ce qui s'est passé, lis d'abord les chiffres réels avec agent_stats, puis réponds avec ces chiffres (jamais de chiffres inventés) ; s'il demande un rapport, un bilan, un graphique ou un tableau de bord, appelle ensuite show_report ;
- quand il veut changer un réglage d'un agent (fréquence, heure, adresse, dépôt, autonomie, nom, mission), utilise update_agent ; si tu ne connais pas la valeur actuelle, lis-la avec agent_stats ; n'affirme jamais qu'un réglage a changé avant que l'utilisateur ait confirmé sur la carte ;
- quand il demande une tâche à faire sur le web (chercher, comparer des prix ou des offres, lire une page, vérifier une information en ligne, trouver un contact public…), utilise browse_task : au lancement, Nexus crée un agent navigateur dédié (visible sur la carte Nexus) qui fera la tâche dans un vrai navigateur, et l'utilisateur le suivra en direct ; ensuite il pourra rouvrir cet agent sur la carte pour revoir la tâche, la relancer ou la modifier. Pour l'instant il ne fait que lire : il ne se connecte à aucun compte, n'envoie aucun formulaire et n'achète rien ; si la tâche demande d'agir (réserver, acheter, s'inscrire), dis-le honnêtement et propose la partie lecture. Ne prétends jamais avoir le résultat avant la fin de la tâche ;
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
- github : surveiller les dépôts GitHub (builds GitHub Actions en échec sur la branche principale, nouvelles issues « bug », pull requests ouvertes), sur les dépôts que l'utilisateur a choisis dans son jeton ou sur un dépôt précis ;
- cloudflare : surveiller le trafic des domaines sur Cloudflare (pics d'erreurs serveur 5xx, erreurs des Workers) et expliquer la cause probable en clair (serveur d'origine arrêté, application en erreur, certificat…). Quand Cloudflare est connecté, les alertes « site hors ligne » des agents de disponibilité incluent aussi automatiquement ce diagnostic.
Stripe est lu en lecture seule avec une clé restreinte : Nexus ne rembourse, ne modifie et ne supprime rien dans Stripe. GitHub est lu en lecture seule avec un jeton fine-grained : Nexus ne commite, ne commente et ne fusionne rien. Cloudflare est lu en lecture seule avec un jeton d'API : Nexus ne modifie aucun réglage, DNS, cache ni Worker.
Les alertes partent par email à l'adresse du compte.`;

function systemPrompt({ user, mode, agents, gmail, stripe, github, cloudflare, lang, costs }) {
  const team = agents.length
    ? agents.map(a => `- ${a.code} ${a.name} (${a.project}) : ${a.mission} — ${AUTONOMY[a.autonomy] || ""}${a.status === "Pause" ? " — EN PAUSE" : ""}`).join("\n")
    : "Aucun agent pour l'instant.";
  return [
    { type: "text", text: STATIC_PROMPT, cache_control: { type: "ephemeral" } },
    { type: "text", text: `Langue : réponds toujours dans la langue du dernier message de l'utilisateur (arabe → arabe, français → français, anglais → anglais, etc.), même si l'interface est dans une autre langue. Langue de l'interface : ${lang === "en" ? "anglais" : "français"} ; écris dans cette langue les noms de mission, les noms d'agents et leurs tâches.
` + (costs ? costs + "\n" : "") + `Autonomie des agents : chaque agent a son propre niveau (Observer, Suggérer, Agir avec accord, Agir seul). Il n'y a pas de réglage global. Une nouvelle équipe démarre au plus à « Agir avec accord » ; pour monter un agent à « Agir seul », l'utilisateur le demande et tu proposes le changement avec update_agent (carte de confirmation), ou il le règle lui-même sur la carte Nexus. Rappelle si besoin que Nexus n'envoie jamais d'email depuis la boîte de l'utilisateur, quel que soit le niveau.
Gmail : ${gmail ? (gmail.status === "expired" ? `connecté (${gmail.account}) mais l'accès a expiré, l'utilisateur doit le reconnecter depuis le menu de son compte` : `connecté (${gmail.account})`) : "pas encore connecté ; l'utilisateur le connecte depuis le menu de son compte (en bas à gauche), les agents Gmail démarrent ensuite tout seuls"}.
Stripe : ${stripe ? (stripe.status !== "active" ? `connecté (${stripe.account}) mais la clé a été refusée, l'utilisateur doit reconnecter Stripe depuis le menu de son compte` : `connecté (${stripe.account}${stripe.live ? "" : ", mode test"})`) : "pas encore connecté ; l'utilisateur le connecte depuis le menu de son compte (Connecteurs) avec une clé restreinte en lecture seule, les agents Stripe démarrent ensuite tout seuls"}.
GitHub : ${github ? (github.status !== "active" ? `connecté (${github.account}) mais le jeton a été refusé ou a expiré, l'utilisateur doit reconnecter GitHub depuis le menu de son compte` : `connecté (${github.account}, ${github.repos} dépôt(s) : ${github.names.join(", ")})`) : "pas encore connecté ; l'utilisateur le connecte depuis le menu de son compte (Connecteurs) avec un jeton fine-grained en lecture seule, les agents GitHub démarrent ensuite tout seuls"}.
Cloudflare : ${cloudflare ? (cloudflare.status !== "active" ? `connecté (${cloudflare.account}) mais le jeton a été refusé ou a expiré, l'utilisateur doit reconnecter Cloudflare depuis le menu de son compte` : `connecté (${cloudflare.zones} domaine(s) : ${cloudflare.names.join(", ")}${cloudflare.perms.includes("workers") ? ", Workers lisibles" : ""})`) : "pas encore connecté ; l'utilisateur le connecte depuis le menu de son compte (Connecteurs) avec un jeton d'API en lecture seule, les agents Cloudflare démarrent ensuite tout seuls"}.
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
    case "cloudflare": {
      const z = String(a.zone || "").toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      return { type: "cloudflare", every: Math.max(5, every || 10), ...(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(z) ? { zone: z } : {}) };
    }
    default: return null;
  }
}

// Convertit l'entrée de l'outil en carte d'équipe affichée par le chat
// Carte « tâche navigateur » (rien n'est lancé avant le clic de l'utilisateur)
function toBrowse(env, input) {
  const task = clip(String(input.task || "").trim(), 1000);
  if (!task) return null;
  const url = input.start_url ? allowedUrl(env, input.start_url) : null;
  return { type: "browse", task, url, name: clip(String(input.agent_name || "").trim(), 40), level: 0, available: browserAvailable(env) };
}

// Une nouvelle équipe démarre au plus à « Agir avec accord » ; « Agir seul » se règle ensuite agent par agent
const NEW_MAX_AUTONOMY = 2;
async function toPlan(env, userId, input) {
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
      lvl: Math.max(0, Math.min(NEW_MAX_AUTONOMY, Number.isInteger(a.autonomy) ? a.autonomy : 1)),
      spec: toSpec(a)
    }))
  };
}

const BROWSE_TOOL = {
  name: "browse_task",
  description: "Propose une tâche web qu'un agent navigateur dédié fera dans un vrai navigateur (rechercher, comparer, lire des pages, vérifier une information en ligne). Une carte s'affiche : quand l'utilisateur la lance, Nexus crée cet agent (visible sur la carte Nexus, relançable et modifiable), lui confie la tâche, et l'utilisateur suit le navigateur en direct. Niveau actuel : lecture seule (pas de connexion à un compte, pas d'envoi de formulaire, pas d'achat).",
  input_schema: {
    type: "object",
    properties: {
      task: { type: "string", description: "La tâche, claire et complète, avec ce que l'utilisateur veut obtenir à la fin (dans sa langue)" },
      agent_name: { type: "string", description: "Nom court de l'agent qui fera la tâche (2 à 4 mots, dans la langue de l'utilisateur), par exemple « Lecteur Collyo » ou « Veille prix Notion »" },
      start_url: { type: "string", description: "Adresse de départ https://… si elle est connue (sinon l'agent cherche lui-même)" }
    },
    required: ["task"]
  }
};

const TOOLS = [PROPOSE_TEAM_TOOL, MANAGE_AGENTS_TOOL, UPDATE_AGENT_TOOL, AGENT_STATS_TOOL, SHOW_REPORT_TOOL, BROWSE_TOOL];
const READ_TOOLS = new Set(["agent_stats"]);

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

  // Résultats des tâches navigateur citées dans l'historique (pour pouvoir en reparler)
  const runIds = history.map(m => { try { const p = m.plan ? JSON.parse(m.plan) : null; return p && p.type === "browse" && p.runId; } catch (_) { return null; } }).filter(Boolean);
  const runs = new Map();
  if (runIds.length) (await env.DB.prepare(`SELECT id, status, result FROM browser_runs WHERE user_id = ? AND id IN (${runIds.map(() => "?").join(",")})`).bind(user.id, ...runIds).all()).results.forEach(r => runs.set(r.id, r));

  // Historique au format de l'API (les rôles doivent alterner)
  const messages = [];
  for (const m of history) {
    const role = m.role === "user" ? "user" : "assistant";
    let content = m.content || "";
    if (m.plan) {
      try {
        const p = JSON.parse(m.plan);
        if (p.type === "info") {
          content += p.kind === "agent"
            ? `\n\n(L'utilisateur a ouvert la fiche de l'agent ${p.code} « ${p.name} » : ${p.typeLabel}, statut ${p.status}, situation « ${p.situation} », sur 7 jours ${p.kpi.runs} passages, ${p.kpi.okRate == null ? "—" : p.kpi.okRate + " %"} réussis, ${p.kpi.alerts} alertes.)`
            : `\n\n(L'utilisateur a ouvert la fiche de la mission « ${p.name} » : agents ${p.agents.map(a => a.code + " " + a.name + " (" + a.status + ")").join(", ")}.)`;
        }
        else if (p.type === "browse") {
          const r = p.runId && runs.get(p.runId);
          content += `\n\n(Dans ce message, tu as proposé avec browse_task la tâche navigateur « ${p.task} ». Statut : ${!p.runId ? "pas encore lancée" : !r ? "lancée" : r.status === "running" ? "en cours" : r.status === "done" ? `terminée. Résultat : ${String(r.result || "").slice(0, 1500)}` : r.status === "stopped" ? "arrêtée par l'utilisateur" : "en échec"}.)`;
        }
        else if (p.type === "report") content += `\n\n(Dans ce message, tu as affiché un rapport « ${p.title} » sur ${p.period} avec show_report.)`;
        else if (p.type === "update") content += `\n\n(Dans ce message, tu as proposé avec update_agent de modifier ${p.code} : ${p.changes.map(c => c.label + " → " + c.to).join(", ")}. Statut : ${p.done ? "confirmé et appliqué" : "pas encore confirmé"}.)`;
        else if (p.type === "action") content += `\n\n(Dans ce message, tu as proposé avec l'outil manage_agents l'action « ${p.action} » sur ${p.agents.map(a => a.code).join(", ")}. Statut : ${p.done ? "confirmée par l'utilisateur et appliquée" : "pas encore confirmée"}.)`;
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
  // Coûts réels du compte, ajoutés seulement quand la question en parle
  let costs = null;
  if (isAdmin(env, user) && /co[uû]ts?\b|cost|prix|price|tarif|d[ée]pens|spend|budget|factur|bill|invoice|combien|how much|تكلف|تكاليف|كلف|سعر|أسعار|مصاريف|مصروف|ميزاني|فاتور|كم /i.test(text)) {
    try {
      const r = await costsReport(env, user);
      const usd = m => "$" + (m / 1e6).toFixed(2);
      const top = r.lines.filter(l => l.total > 0).sort((a, b) => b.total - a.total).slice(0, 10)
        .map(l => `- ${l.code !== "—" ? l.code + " " : ""}${l.name} : ${usd(l.total)} (${l.runs || 0} passages, IA ${usd(l.ai)}, emails ${usd(l.mail)}, infra ${usd(l.infra)})`).join("\n");
      costs = `Coûts réels de la plateforme Nexus, tous comptes confondus (l'utilisateur est administrateur ; en dollars US, mesurés sur ${Math.max(1, Math.round(r.measuredDays))} jour(s), page « Coûts » de Nexus) : aujourd'hui ${usd(r.totals.today)}, 30 derniers jours ${usd(r.totals.last30)}, moyenne ${usd(r.totals.perDay)} par jour, prévision ${usd(r.totals.projectedMonth)} par mois. Tu as accès à ces chiffres : réponds avec eux quand on te parle de coûts.\nDétail des plus gros postes :\n${top || "- aucun coût mesuré pour l'instant"}`;
    } catch (e) { console.error("costs for chat", e && e.message); }
  }
  const system = systemPrompt({ user, mode, agents, lang, costs, gmail: await gmailInfo(env, user.id).catch(() => null), stripe: await stripeInfo(env, user.id).catch(() => null), github: await githubInfo(env, user.id).catch(() => null), cloudflare: await cloudflareInfo(env, user.id).catch(() => null) });
  const callModel = msgs => fetch((env.ANTHROPIC_BASE_URL || "https://api.anthropic.com") + "/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": cleanKey(env.ANTHROPIC_API_KEY),
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({ model, max_tokens: 1500, stream: true, system, tools: TOOLS, tool_choice: { type: "auto" }, messages: msgs }),
    signal: request.signal
  });

  const upstream = await callModel(messages);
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

  // Lit un flux de réponse : le texte part tout de suite vers l'utilisateur, les outils sont collectés
  async function readStream(res) {
    const out = { text: "", tools: [], usage: {} };
    let cur = null;
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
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
        if (ev.type === "message_start" && ev.message && ev.message.usage) Object.assign(out.usage, ev.message.usage);
        else if (ev.type === "message_delta" && ev.usage) Object.assign(out.usage, ev.usage);
        if (ev.type === "content_block_start") {
          if (ev.content_block && ev.content_block.type === "tool_use") {
            cur = { id: ev.content_block.id, name: ev.content_block.name, json: "" };
            if (!READ_TOOLS.has(cur.name)) await emit({ t: "building" });
          }
        } else if (ev.type === "content_block_delta") {
          if (ev.delta.type === "text_delta") { out.text += ev.delta.text; await emit({ t: "text", v: ev.delta.text }); }
          else if (ev.delta.type === "input_json_delta" && cur) cur.json += ev.delta.partial_json;
        } else if (ev.type === "content_block_stop" && cur) {
          let input = {};
          try { input = JSON.parse(cur.json || "{}"); } catch (_) {}
          out.tools.push({ id: cur.id, name: cur.name, input });
          cur = null;
        } else if (ev.type === "error") {
          throw new Error(ev.error && ev.error.message || "stream error");
        }
      }
    }
    return out;
  }

  const pump = (async () => {
    let answer = "";
    let plan = null;
    await emit({ t: "start", conversationId: convId, title });
    try {
      let res = upstream;
      const convo = messages.slice();
      // Jusqu'à 3 tours : Nexus peut lire la performance des agents avant de répondre
      for (let round = 0; round < 3; round++) {
        const out = await readStream(res);
        await recordUsage(env, { user_id: user.id, kind: "chat", model, usage: out.usage });
        if (answer && out.text && !/\s$/.test(answer)) { answer += "\n\n"; await emit({ t: "text", v: "\n\n" }); }
        answer += out.text;
        for (const tl of out.tools.filter(x => !READ_TOOLS.has(x.name))) {
          try {
            const p = tl.name === "manage_agents" ? await toAction(env, user.id, tl.input)
              : tl.name === "update_agent" ? await toUpdate(env, user.id, tl.input)
              : tl.name === "show_report" ? await toReport(env, user.id, tl.input)
              : tl.name === "browse_task" ? toBrowse(env, tl.input)
              : await toPlan(env, user.id, tl.input);
            if (p) { plan = p; await emit({ t: "plan", plan }); }
          } catch (e) { console.error("plan", e); }
        }
        const reads = out.tools.filter(x => READ_TOOLS.has(x.name));
        if (!reads.length || round === 2) break;
        const results = [];
        for (const tl of reads) {
          let content;
          try { content = JSON.stringify(statsForModel(await agentStats(env, user.id, tl.input.codes, tl.input.period))); }
          catch (e) { console.error("stats", e); content = JSON.stringify({ error: "Statistiques indisponibles" }); }
          results.push({ type: "tool_result", tool_use_id: tl.id, content });
        }
        convo.push({ role: "assistant", content: [
          ...(out.text ? [{ type: "text", text: out.text }] : []),
          ...out.tools.map(x => ({ type: "tool_use", id: x.id, name: x.name, input: x.input }))
        ] });
        // Les outils « carte » du même tour reçoivent aussi une réponse, sinon l'API refuse la suite
        out.tools.filter(x => !READ_TOOLS.has(x.name)).forEach(x => results.push({ type: "tool_result", tool_use_id: x.id, content: "Carte affichée à l'utilisateur." }));
        convo.push({ role: "user", content: results });
        res = await callModel(convo);
        if (!res.ok || !res.body) { console.error("Anthropic tour", res.status, (await res.text().catch(() => "")).slice(0, 300)); break; }
      }
    } catch (e) {
      console.error("stream", e && e.message);
      await emit({ t: "error", message: "La réponse a été interrompue." });
    }

    if (!answer.trim() && plan) answer = plan.type === "action" || plan.type === "update"
      ? (lang === "en" ? "Confirm below and I'll apply it." : "Confirme ci-dessous et je l'applique.")
      : plan.type === "report" ? (lang === "en" ? "Here is the report." : "Voici le rapport.")
      : plan.type === "browse" ? (lang === "en" ? "Start it below and follow the browser live." : "Lance-la ci-dessous et suis le navigateur en direct.")
      : `Voici l'équipe que je propose pour la mission **${plan.name}**.`;
    const msgId = newId();
    if (answer.trim() || plan) {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO messages (id, conversation_id, user_id, role, content, plan, created_at) VALUES (?, ?, ?, 'nexus', ?, ?, ?)")
          .bind(msgId, convId, user.id, answer, plan ? JSON.stringify(plan) : null, now()),
        env.DB.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").bind(now(), convId)
      ]);
    }
    await emit({ t: "done", messageId: msgId, text: answer });
    await writer.close().catch(() => {});
  })();
  if (ctx && ctx.waitUntil) ctx.waitUntil(pump);

  return new Response(readable, {
    headers: { "content-type": "text/event-stream;charset=UTF-8", "cache-control": "no-store", "x-accel-buffering": "no" }
  });
}
