-- Comptes connectés (Gmail pour l'instant) et emails analysés par les agents

CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  account TEXT,
  refresh_token TEXT,          -- chiffré (AES-GCM, clé TOKEN_KEY)
  access_token TEXT,           -- chiffré
  access_expires_at INTEGER,
  scopes TEXT,
  status TEXT NOT NULL DEFAULT 'active',  -- active | expired
  state TEXT,                  -- JSON : dernier passage, étiquettes créées…
  lock_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (user_id, provider)
);

-- Emails récents déjà classés (métadonnées seulement, effacées après 7 jours)
CREATE TABLE IF NOT EXISTS mail_items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  msg_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  sender TEXT,
  subject TEXT,
  summary TEXT,
  category TEXT,
  urgent INTEGER NOT NULL DEFAULT 0,
  needs_reply INTEGER NOT NULL DEFAULT 0,
  received_at INTEGER NOT NULL,
  labeled INTEGER NOT NULL DEFAULT 0,
  alerted INTEGER NOT NULL DEFAULT 0,
  drafted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, msg_id)
);
CREATE INDEX IF NOT EXISTS idx_mail_items_user_time ON mail_items(user_id, received_at);
