-- Nexus : schéma initial (comptes, sessions, conversations, missions, agents)

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  plan TEXT NOT NULL DEFAULT 'beta',
  created_at INTEGER NOT NULL
);

-- Liens magiques : seul le hash du jeton est stocké
CREATE TABLE IF NOT EXISTS login_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_tokens_email ON login_tokens(email, created_at);

-- Sessions : seul le hash de l'identifiant de session est stocké
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id, updated_at);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'nexus')),
  content TEXT NOT NULL,
  plan TEXT,                -- équipe proposée (JSON), si Nexus en a proposé une
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_user_day ON messages(user_id, created_at);

CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,       -- "Permanent" ou "Temporaire · 48 h"
  status TEXT NOT NULL DEFAULT 'active',
  message_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_missions_user ON missions(user_id, created_at);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mission_id TEXT REFERENCES missions(id) ON DELETE SET NULL,
  code TEXT NOT NULL,       -- AG-01, AG-02… unique par utilisateur
  name TEXT NOT NULL,
  mission TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT 'Général',
  permanent INTEGER NOT NULL DEFAULT 1,
  autonomy INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'En attente',
  situation TEXT NOT NULL DEFAULT 'Créé par Nexus, en attente du premier passage',
  last_activity INTEGER,
  next_run TEXT,
  settings TEXT,            -- réglages de l'onglet Personnaliser (JSON)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (user_id, code)
);
CREATE INDEX IF NOT EXISTS idx_agents_user ON agents(user_id);

-- Historique des réglages d'un agent (10 dernières versions conservées)
CREATE TABLE IF NOT EXISTS agent_versions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  settings TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_versions_agent ON agent_versions(agent_id, created_at);
