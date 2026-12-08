-- Exécution réelle des agents : plan de vérification, état et historique des passages

ALTER TABLE agents ADD COLUMN spec TEXT;          -- ce que l'agent vérifie (JSON : type, url, every…)
ALTER TABLE agents ADD COLUMN state TEXT;         -- mémoire de l'agent entre deux passages (JSON)
ALTER TABLE agents ADD COLUMN next_run_at INTEGER; -- prochain passage (ms)
CREATE INDEX IF NOT EXISTS idx_agents_due ON agents(next_run_at);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  ok INTEGER NOT NULL,          -- 1 si tout va bien
  alert INTEGER NOT NULL DEFAULT 0, -- 1 si une alerte a été envoyée
  summary TEXT NOT NULL,
  latency_ms INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_runs_agent ON agent_runs(agent_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_runs_user ON agent_runs(user_id, created_at);
