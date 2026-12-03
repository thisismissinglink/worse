# worse

`worse` provisions LinkedIn cookie sessions from stored account credentials and
publishes them to a versioned PostgreSQL session store. It runs as a Cloudflare
Worker: credentials live in D1 encrypted with AES-256-GCM, login happens in
Cloudflare Browser Rendering against LinkedIn's real login page, and only a
session that LinkedIn accepts is written to Postgres.

```
credentials (D1, encrypted)
        │
        ▼
Browser Rendering ──► LinkedIn login ──► li_at / JSESSIONID
        │
        ▼
GET /voyager/api/me (validation)
        │
        ▼
PostgreSQL session_versions (only if valid)
```

A failed login, checkpoint, CAPTCHA, MFA prompt, or rejected cookie leaves the
previously published version untouched.

## Data model

### D1 — account catalog

```sql
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_enc TEXT NOT NULL,   -- v1.<iv-b64>.<ciphertext-b64>, AES-256-GCM
  proxy TEXT,
  user_agent TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_refresh_at TEXT,
  last_error TEXT
);
```

Passwords are never returned by the API and never logged. The encryption key is
the `WORSE_CREDENTIAL_KEY` secret (32 bytes, base64 or 64 hex chars). Each
record uses a random IV and the account id as AEAD associated data.

### PostgreSQL — versioned sessions

`session_versions` stores the cookie payloads the consumer already reads:

```sql
CREATE TABLE session_versions (
  version_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id TEXT NOT NULL,
  payload JSONB,
  valid BOOLEAN NOT NULL DEFAULT TRUE,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  invalidated_at TIMESTAMPTZ,
  CONSTRAINT session_versions_valid_payload CHECK (NOT valid OR payload IS NOT NULL)
);
CREATE UNIQUE INDEX session_versions_one_valid
  ON session_versions(session_id) WHERE valid;
```

Payload shape:

```json
{
  "id": "acct-01",
  "li_at": "AQED...",
  "jsessionid": "ajax:1234567890",
  "bcookie": "\"v=2&...\"",
  "bscookie": "\"v=1&...\"",
  "proxy": "socks5://user:pass@host:1080",
  "user_agent": "Mozilla/5.0 ..."
}
```

Import rules:

- identical payload → only `last_seen_at` moves;
- changed payload → the previous valid version is invalidated and a new version
  is inserted;
- a session manually disabled with `POST /sessions/{id}/valid` stays disabled
  through later imports until explicitly re-enabled.

## HTTP API

All routes except `GET /healthz` require `Authorization: Bearer <WORSE_ADMIN_TOKEN>`.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/healthz` | liveness |
| POST | `/admin/migrate` | create `session_versions` |
| POST | `/admin/refresh-all` | refresh every enabled account |
| GET | `/accounts` | list accounts (metadata only) |
| POST | `/accounts` | store an account |
| GET | `/accounts/{id}` | account metadata |
| PATCH | `/accounts/{id}` | change password/proxy/user-agent/enabled |
| DELETE | `/accounts/{id}` | remove an account |
| POST | `/accounts/{id}/refresh` | provision and publish immediately |
| POST | `/sessions/import` | publish already-authorized cookies |
| GET | `/sessions?valid=true` | version metadata (no payloads) |
| POST | `/sessions/{id}/valid` | enable/disable the latest version |

Create an account:

```sh
curl -X POST "$WORSE_BASE_URL/accounts" \
  -H "Authorization: Bearer $WORSE_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"email":"user@example.com","password":"...","proxy":"socks5://user:pass@host:1080"}'
```

Provision now:

```sh
curl -X POST "$WORSE_BASE_URL/accounts/acct_0123456789abcdef/refresh" \
  -H "Authorization: Bearer $WORSE_ADMIN_TOKEN"
```

Import cookies without a browser (still validated by default):

```sh
curl -X POST "$WORSE_BASE_URL/sessions/import" \
  -H "Authorization: Bearer $WORSE_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"validate":true,"sessions":[{"id":"acct-01","li_at":"...","jsessionid":"ajax:..."}]}'
```

## Deployment

1. Create the D1 database and apply the account schema:

   ```sh
   wrangler d1 create worse
   wrangler d1 execute worse --remote --file migrations/0001_accounts.sql
   ```

2. Create a Hyperdrive configuration pointing at the PostgreSQL database and
   put its id in `wrangler.toml`.

3. Set the secrets:

   ```sh
   openssl rand -base64 32        # value for WORSE_CREDENTIAL_KEY
   openssl rand -hex 32           # value for WORSE_ADMIN_TOKEN
   wrangler secret put WORSE_CREDENTIAL_KEY
   wrangler secret put WORSE_ADMIN_TOKEN
   ```

4. Deploy and run the Postgres migration:

   ```sh
   wrangler deploy
   curl -X POST "$WORSE_BASE_URL/admin/migrate" \
     -H "Authorization: Bearer $WORSE_ADMIN_TOKEN"
   ```

5. Add accounts and trigger a refresh. The cron in `wrangler.toml`
   (`0 */6 * * *`) refreshes every enabled account; set
   `WORSE_REFRESH_ENABLED=false` to pause it.

### Binding checklist

| Binding | Type | Required |
| --- | --- | --- |
| `DB` | D1 | yes |
| `HYPERDRIVE` | Hyperdrive | yes |
| `BROWSER` | Browser Rendering | for credential login |
| `WORSE_CREDENTIAL_KEY` | secret | yes |
| `WORSE_ADMIN_TOKEN` | secret | yes |

## Security notes

- The API is admin-only; put it behind Cloudflare Access or an equivalent
  policy in addition to the bearer token.
- Passwords are encrypted at rest and decrypted only inside a refresh attempt.
- No cookie, password, or token is written to logs or API responses;
  `GET /sessions` returns only version metadata.
- The browser provider does not bypass checkpoints, CAPTCHAs, or MFA. It reports
  `login_challenge` and stops. A human must resolve the challenge.
- Browser Rendering exits from Cloudflare's network, which may differ from the
  `proxy` later used for API calls. Keep that in mind for accounts with strict
  location checks.
- Deactivate an account (`PATCH {"enabled":false}`) instead of deleting it if
  you want to keep its published session.

## Limitations

- LinkedIn can change its login page or add a challenge at any time; that is a
  provider failure, not a session-store failure.
- A credential login is rate-limited by LinkedIn. The cron is intentionally
  sequential and every six hours by default.
- The Postgres connection uses `nodejs_compat` and the `pg` driver over
  Hyperdrive.

## Development

```sh
npm install
npm test
npm run typecheck
wrangler dev
```

Tests use an in-memory account store, an in-memory session store, and PGlite
(real PostgreSQL SQL in WASM) for the Postgres adapter. No network or Cloudflare
account is required.
