export interface Env {
  DB: D1Database;
  HYPERDRIVE: { connectionString: string };
  BROWSER?: Fetcher;
  WORSE_ADMIN_TOKEN: string;
  WORSE_CREDENTIAL_KEY: string;
  WORSE_LOGIN_URL?: string;
  WORSE_VALIDATE_URL?: string;
  WORSE_USER_AGENT?: string;
  WORSE_REFRESH_ENABLED?: string;
}
