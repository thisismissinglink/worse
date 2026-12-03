import { WorseError } from "../errors";
import type { Session } from "../sessions/types";
import { normalizeJsessionid } from "../sessions/types";

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

export type ValidationReason =
  | "auth_required"
  | "rate_limited"
  | "upstream_error"
  | "network_error";

export interface ValidationResult {
  valid: boolean;
  reason?: ValidationReason;
  memberId?: string;
  publicIdentifier?: string;
}

export interface ValidateOptions {
  fetchImpl?: typeof fetch;
  validateUrl?: string;
  userAgent?: string;
}

interface MiniProfile {
  entityUrn?: unknown;
  publicIdentifier?: unknown;
  firstName?: unknown;
  lastName?: unknown;
}

interface MePayload {
  data?: Record<string, unknown>;
  included?: unknown[];
  miniProfile?: MiniProfile;
  plainId?: unknown;
}

function resolveRef(value: unknown, byUrn: Map<string, MiniProfile>): MiniProfile | null {
  if (typeof value === "string" && value.startsWith("urn:")) return byUrn.get(value) ?? null;
  if (value && typeof value === "object") return value as MiniProfile;
  return null;
}

function extractMember(payload: MePayload): { memberId: string; publicIdentifier: string } | null {
  const byUrn = new Map<string, MiniProfile>();
  for (const item of payload.included ?? []) {
    if (item && typeof item === "object") {
      const profile = item as MiniProfile;
      if (typeof profile.entityUrn === "string") byUrn.set(profile.entityUrn, profile);
    }
  }

  const data = (payload.data ?? payload) as Record<string, unknown>;
  let mini: MiniProfile | null = null;
  if (data["*miniProfile"] !== undefined) {
    mini = resolveRef(data["*miniProfile"], byUrn);
  } else if (data.miniProfile) {
    mini = data.miniProfile as MiniProfile;
  } else if (payload.miniProfile) {
    mini = payload.miniProfile;
  }
  if (!mini) {
    mini =
      (payload.included ?? []).find((item) => {
        if (!item || typeof item !== "object") return false;
        const candidate = item as Record<string, unknown>;
        return (
          candidate.$type === "com.linkedin.voyager.identity.shared.MiniProfile" ||
          typeof candidate.publicIdentifier === "string"
        );
      }) as MiniProfile | undefined ?? null;
  }

  const plainId = data.plainId ?? payload.plainId;
  const memberId =
    (mini && typeof mini.entityUrn === "string" ? mini.entityUrn : "") ||
    (plainId !== undefined && plainId !== null ? String(plainId) : "");
  const publicIdentifier =
    mini && typeof mini.publicIdentifier === "string" ? mini.publicIdentifier : "";
  if (memberId === "" && publicIdentifier === "") return null;
  return { memberId, publicIdentifier };
}

/**
 * Calls the same endpoint Workey's auth.validate uses and applies the same
 * auth wall rules. Cookie values never appear in errors.
 */
export async function validateLinkedInSession(
  session: Session,
  options: ValidateOptions = {},
): Promise<ValidationResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = options.validateUrl ?? "https://www.linkedin.com/voyager/api/me";
  const jsessionid = normalizeJsessionid(session.jsessionid);
  const cookies = [
    `li_at=${session.li_at}`,
    `JSESSIONID="${jsessionid}"`,
    ...(session.bcookie ? [`bcookie=${session.bcookie}`] : []),
    ...(session.bscookie ? [`bscookie=${session.bscookie}`] : []),
  ].join("; ");

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        cookie: cookies,
        "csrf-token": jsessionid,
        accept: "application/vnd.linkedin.normalized+json+2.1",
        "x-li-lang": "en_US",
        "user-agent": session.user_agent ?? options.userAgent ?? DEFAULT_USER_AGENT,
      },
    });
  } catch {
    return { valid: false, reason: "network_error" };
  }

  if (response.status >= 300 && response.status < 400) {
    return { valid: false, reason: "auth_required" };
  }
  if (response.status === 401 || response.status === 403) {
    return { valid: false, reason: "auth_required" };
  }
  if (response.status === 429 || response.status === 999) {
    return { valid: false, reason: "rate_limited" };
  }
  if (!response.ok) {
    return { valid: false, reason: "upstream_error" };
  }

  const body = (await response.json().catch(() => null)) as MePayload | null;
  if (!body || typeof body !== "object") {
    return { valid: false, reason: "auth_required" };
  }
  const member = extractMember(body);
  if (!member) return { valid: false, reason: "auth_required" };
  return { valid: true, ...member };
}

export function requireValid(result: ValidationResult): void {
  if (result.valid) return;
  const reason = result.reason ?? "auth_required";
  const status = reason === "rate_limited" ? 429 : 502;
  throw new WorseError(`session_${reason}`, `LinkedIn rejected the session (${reason})`, status);
}
