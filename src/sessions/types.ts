import { WorseError } from "../errors";

/** JSON shape stored in the versioned session store. */
export interface Session {
  id: string;
  li_at: string;
  jsessionid: string;
  bcookie?: string;
  bscookie?: string;
  proxy?: string;
  user_agent?: string;
}

export interface SessionVersion {
  version_id: number;
  session_id: string;
  valid: boolean;
  imported_at: string;
  last_seen_at: string;
  invalidated_at?: string | null;
}

export interface PublishResult {
  kept: number;
  rotated: number;
  inserted: number;
}

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const PROXY_SCHEMES = new Set(["http:", "https:", "socks5:", "socks5h:"]);

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

export function validateSessions(sessions: Session[]): void {
  if (sessions.length === 0) {
    throw new WorseError("empty_sessions", "at least one session is required");
  }
  const seen = new Set<string>();
  sessions.forEach((session, index) => {
    const label = `session ${index + 1}`;
    if (!nonEmpty(session.id) || !ID_PATTERN.test(session.id.trim())) {
      throw new WorseError("invalid_session", `${label}: invalid id`);
    }
    if (!nonEmpty(session.li_at)) {
      throw new WorseError("invalid_session", `${label}: missing li_at`);
    }
    if (!nonEmpty(session.jsessionid)) {
      throw new WorseError("invalid_session", `${label}: missing jsessionid`);
    }
    if (seen.has(session.id.trim())) {
      throw new WorseError("invalid_session", `${label}: duplicate id`);
    }
    seen.add(session.id.trim());
    if (session.proxy) {
      let url: URL;
      try {
        url = new URL(session.proxy);
      } catch {
        throw new WorseError("invalid_session", `${label}: invalid proxy url`);
      }
      if (!PROXY_SCHEMES.has(url.protocol) || url.hostname === "") {
        throw new WorseError("invalid_session", `${label}: invalid proxy url`);
      }
    }
  });
}

/** Mirrors Go's struct order/omitempty so JSONB equality matches Workey. */
export function sessionPayload(session: Session): string {
  const payload: Record<string, string> = {
    id: session.id.trim(),
    li_at: session.li_at,
    jsessionid: session.jsessionid,
  };
  if (session.bcookie) payload.bcookie = session.bcookie;
  if (session.bscookie) payload.bscookie = session.bscookie;
  if (session.proxy) payload.proxy = session.proxy;
  if (session.user_agent) payload.user_agent = session.user_agent;
  return JSON.stringify(payload);
}

export function normalizeJsessionid(value: string): string {
  return value.trim().replace(/^"+|"+$/g, "");
}
