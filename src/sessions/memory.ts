import { WorseError } from "../errors";
import type { SessionStore } from "./sql";
import type { PublishResult, Session, SessionVersion } from "./types";
import { sessionPayload, validateSessions } from "./types";

interface Entry {
  version_id: number;
  session_id: string;
  payload: string | null;
  valid: boolean;
  imported_at: string;
  last_seen_at: string;
  invalidated_at: string | null;
}

/** In-memory implementation of the same versioning semantics, used by tests/dev. */
export class MemorySessionStore implements SessionStore {
  private readonly bySession = new Map<string, Entry[]>();
  private nextVersion = 1;

  constructor(private readonly now: () => Date = () => new Date()) {}

  async migrate(): Promise<void> {}

  async publish(sessions: Session[]): Promise<PublishResult> {
    validateSessions(sessions);
    const result: PublishResult = { kept: 0, rotated: 0, inserted: 0 };
    const timestamp = this.now().toISOString();

    for (const session of sessions) {
      const id = session.id.trim();
      const payload = sessionPayload(session);
      const versions = this.bySession.get(id) ?? [];
      const latest = versions[versions.length - 1];

      if (latest && latest.payload === payload) {
        latest.last_seen_at = timestamp;
        result.kept++;
        continue;
      }

      const wasValid = latest?.valid ?? true;
      if (latest && latest.valid) {
        latest.valid = false;
        latest.invalidated_at = timestamp;
        result.rotated++;
      }

      versions.push({
        version_id: this.nextVersion++,
        session_id: id,
        payload,
        valid: wasValid,
        imported_at: timestamp,
        last_seen_at: timestamp,
        invalidated_at: wasValid ? null : timestamp,
      });
      this.bySession.set(id, versions);
      result.inserted++;
    }
    return result;
  }

  async list(valid: boolean): Promise<SessionVersion[]> {
    const out: SessionVersion[] = [];
    for (const versions of this.bySession.values()) {
      for (const entry of versions) {
        if (entry.valid !== valid) continue;
        out.push({
          version_id: entry.version_id,
          session_id: entry.session_id,
          valid: entry.valid,
          imported_at: entry.imported_at,
          last_seen_at: entry.last_seen_at,
          invalidated_at: entry.invalidated_at,
        });
      }
    }
    return out.sort((a, b) => {
      const byTime = b.imported_at.localeCompare(a.imported_at);
      return byTime !== 0 ? byTime : b.version_id - a.version_id;
    });
  }

  async setValid(sessionId: string, valid: boolean): Promise<void> {
    const versions = this.bySession.get(sessionId.trim());
    const latest = versions?.[versions.length - 1];
    if (!latest) throw new WorseError("session_not_found", "session not found", 404);
    if (valid && latest.payload === null) {
      throw new WorseError("session_not_found", "latest session version has no payload", 409);
    }
    const timestamp = this.now().toISOString();
    for (const entry of versions) {
      if (!entry.valid) continue;
      entry.valid = false;
      entry.invalidated_at = timestamp;
    }
    if (valid) {
      latest.valid = true;
      latest.invalidated_at = null;
    }
  }

  /** Test helper: raw payload of the latest version. */
  latestPayload(sessionId: string): string | null {
    const versions = this.bySession.get(sessionId);
    return versions?.[versions.length - 1]?.payload ?? null;
  }
}
