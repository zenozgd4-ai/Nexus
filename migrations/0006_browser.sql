-- Agent navigateur : une ligne par tâche (les étapes et captures sont dans le Durable Object BrowserRun)
CREATE TABLE IF NOT EXISTS browser_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  task TEXT NOT NULL,
  url TEXT,
  status TEXT NOT NULL DEFAULT 'running',   -- running, done, failed, stopped
  result TEXT,
  error TEXT,
  steps INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_browser_runs_user ON browser_runs(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_browser_runs_agent ON browser_runs(agent_id, created_at);
