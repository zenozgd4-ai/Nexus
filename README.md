# Nexus

**La salle de contrôle IA de ton SaaS.**
Tu donnes une mission, Nexus forme l'équipe d'agents, et tu les vois travailler.

Nexus est une application payante pour les fondateurs de SaaS et les indie makers. Chaque utilisateur a son propre **Nexus**, un orchestrateur IA, qui crée et pilote des **sous-agents** spécialisés. Ces agents surveillent, analysent et agissent sur les outils du fondateur (site, Stripe, Cloudflare, GitHub, emails), avec son accord.

---

## Le problème

Un fondateur solo fait tout : produit, support, facturation, infrastructure, marketing. Les pannes sont découvertes trop tard, les paiements échoués passent inaperçus, les clients partent sans prévenir.

Les plateformes d'agents existantes (Lindy, Relevance AI, Zapier Agents…) sont généralistes. Il faut y construire ses agents et ses workflows soi-même, et leur facturation au crédit est difficile à prévoir.

## Le concept

### 1. On donne des missions, pas des workflows
L'utilisateur écrit un objectif : « zéro panne ce mois-ci », « je veux savoir chaque matin comment va mon business ». Nexus compose l'équipe de sous-agents nécessaire, **permanents** ou **temporaires**, et la montre sur la carte avant de la lancer. L'utilisateur valide d'un geste.

- **Agent permanent** : tourne selon un planning, jusqu'à ce qu'on l'arrête.
- **Agent temporaire** : a un objectif et une fin. Il s'arrête seul une fois la mission accomplie et envoie un rapport.

### 2. La carte en direct
Le Nexus au centre, les agents reliés par des circuits. Quand un agent agit, son nœud s'allume et l'impulsion part vers Nexus. En touchant un nœud, on voit ce qu'il fait et pourquoi, étape par étape.

### 3. Le mode incident
Les agents croisent les informations entre plusieurs outils. Si le site tombe, Nexus vérifie Cloudflare, le dernier déploiement GitHub et les paiements Stripe, puis affiche **un seul diagnostic** avec une action proposée : « Ton site est en panne depuis 3 min, probablement à cause du déploiement de 14h12. Revenir à la version précédente ? »

### 4. Le brief du matin
Une carte par jour avec l'état du business (site, paiements, trafic, emails importants), envoyée en notification sur le téléphone (application web installable), avec une version audio de 60 secondes.

## Ce qui différencie Nexus

| Idée | Pourquoi c'est important |
|---|---|
| **Curseur d'autonomie** | Chaque agent a un niveau : observer → suggérer → agir avec accord → agir seul. Nexus propose de monter le niveau quand l'agent a fait ses preuves. La confiance se construit progressivement. |
| **Confiance par défaut** | Lecture seule par défaut, journal de chaque action, aucune action sensible sans accord. |
| **Page de statut publique gratuite** | Générée par les agents de surveillance, avec un badge « Propulsé par Nexus ». Chaque client fait connaître Nexus à ses propres utilisateurs. |
| **Compteur de valeur** | Chaque agent affiche ce qu'il coûte et ce qu'il a rapporté (« 4 h économisées, 1 panne évitée »). |
| **API d'abord, navigateur en renfort** | Les outils passent par les API officielles (rapides, fiables). Le navigateur ne sert que quand aucune API n'existe, en lecture seule par défaut. |

## Exemples de missions

- **Moniteur 24/7** : disponibilité et vitesse du site, alerte en cas de panne confirmée.
- **Gardien Stripe** : paiements échoués, litiges, anomalies de revenus.
- **Testeur de parcours** : vérifie chaque jour l'inscription et le paiement comme un vrai client (navigateur).
- **Sentinelle anti-désabonnement** : repère les clients à risque et prépare un email de rétention.
- **Garde du code** : relie une erreur en production à la ligne fautive sur GitHub et propose une correction.
- **Mission jour de lancement** : équipe temporaire de 48 h pour un lancement Product Hunt.
- **Update investisseurs** : rapport mensuel rédigé à partir des vrais chiffres.
- **Veille concurrents** : captures des pages de prix et détection des changements.

## Modèle économique

Abonnement mensuel avec des forfaits clairs, sans crédits opaques. Les montants restent à définir ; la structure envisagée :

- **Starter** : quelques agents, missions de base.
- **Pro** : plus d'agents, mode incident, testeur de parcours.
- **Business** : agents illimités, accès équipe.

Chaque compte a un compteur d'utilisation et un plafond de coût, pour que le coût de l'IA reste toujours sous le prix de l'abonnement.

---

## MVP

1. **Comptes et abonnement** : inscription (Supabase Auth), paiement et gestion d'abonnement (Stripe Billing).
2. **Un Nexus par utilisateur** : orchestrateur isolé avec sa mémoire et son planning, et 2 ou 3 outils simples.
3. **Missions et sous-agents** : création d'agents permanents et temporaires, depuis un modèle ou en décrivant la mission.
4. **Curseur d'autonomie** et journal des actions.
5. **Le dashboard branché sur la vraie base** (au lieu du Google Sheet de la v0).
6. **Page de statut publique** et **compteur de valeur**.

## Feuille de route (après le MVP)

- Mode incident complet (corrélation Cloudflare, GitHub, Stripe)
- Rembobinage de la carte (rejouer la nuit agent par agent)
- Mode simulation (tester une mission sur les données d'hier)
- Brief du matin audio et notifications push
- Testeur de parcours et veille concurrents (navigateur)
- Outil gratuit sans inscription « Teste ton SaaS en 30 secondes »
- Marketplace de modèles de missions
- Packs pour d'autres niches (e-commerce, agences, créateurs) sur le même moteur

---

## Architecture cible

| Brique | Technologie |
|---|---|
| Hébergement et API | Cloudflare Workers |
| Nexus et sous-agents | Cloudflare Agents SDK (un orchestrateur isolé par utilisateur, avec état et planning) |
| Cerveau des agents | API Claude |
| Comptes et base de données | Supabase (Auth + Postgres) |
| Abonnements | Stripe Billing + webhooks |
| Navigateur | Cloudflare Browser Rendering |
| Connexions aux outils du client | OAuth (jetons chiffrés, accès limité par agent) |

### Principes de sécurité

- Isolation stricte des données entre clients.
- Secrets et jetons chiffrés, jamais dans le code.
- Lecture seule par défaut ; validation humaine avant toute action sensible (envoi, paiement, suppression, déploiement).
- Journal de chaque action d'agent.
- Plafond de coût et de durée par exécution.

---

## État actuel : dashboard v0

Le dossier `src/` contient la première version de l'interface, servie par un Worker Cloudflare :

- `src/app.html` (route `/`) : l'interface principale, un chat avec Nexus dans le style de claude.ai. Barre latérale (nouvelle mission, missions en cours, agents actifs, conversations), carte « Équipe proposée » avec le niveau d'autonomie de chaque agent, et bouton **NEXUS** en haut qui ouvre la carte. Les réponses de Nexus sont encore des réponses de démonstration.
- `src/page.html` (route `/nexus`) : la carte des agents (canvas animé, filtres par projet, fiche détaillée d'un agent au toucher, synchronisation automatique toutes les 60 s).
- `src/index.js` : le Worker qui sert les deux pages et le proxy `/api/agents` vers le Google Sheet.

Le Google Sheet doit être partagé en lecture (« Tous les utilisateurs disposant du lien ») et contenir un onglet `agents` avec les colonnes : Nom, Mission, Statut, Dernière activité, Situation, Prochaine exécution, Projet.

### Démarrer en local

```bash
npm install
npm run dev      # http://localhost:8787
npm run check    # vérifie le build sans déployer
npm run deploy   # déploie sur Cloudflare (nécessite `npx wrangler login`)
```

## Backend (v1)

Tout tourne sur Cloudflare : un Worker et une base D1 (`nexus-db`).

- **Connexion** : lien magique par email (Resend), session en cookie HttpOnly de 30 jours.
- **Chat** : `/api/chat` appelle l'API Claude en streaming ; l'outil `propose_team` produit la carte d'équipe.
- **Missions** : « Lancer la mission » crée les agents en base ; la carte et l'onglet Personnaliser lisent et enregistrent en base.
- **Mode démo** : tant que `RESEND_API_KEY` n'est pas configurée, le site reste en démonstration (pas de connexion, données du Google Sheet).

### Secrets (tableau de bord Cloudflare → Worker → Settings → Variables and Secrets)

| Nom | Rôle |
| --- | --- |
| `ANTHROPIC_API_KEY` | Clé API Claude |
| `RESEND_API_KEY` | Clé API Resend pour envoyer les liens de connexion |
| `ALLOWED_EMAILS` (optionnel) | Liste d'emails séparés par des virgules pour une bêta fermée |

### Base de données

```bash
npx wrangler d1 migrations apply nexus-db --local    # en local
npx wrangler d1 migrations apply nexus-db --remote   # en production
```
