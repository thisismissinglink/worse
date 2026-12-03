-- Account catalog. Passwords are stored as v1.<iv-b64>.<ciphertext-b64>
-- using AES-256-GCM; the key lives in the WORSE_CREDENTIAL_KEY secret.
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_enc TEXT NOT NULL,
  proxy TEXT,
  user_agent TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_refresh_at TEXT,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS accounts_enabled ON accounts(enabled);
