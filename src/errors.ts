export class WorseError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
  ) {
    super(message);
    this.name = "WorseError";
  }
}

/** Errors safe to return to an API caller. Never includes cookies or passwords. */
export function toPublicError(error: unknown): { code: string; message: string; status: number } {
  if (error instanceof WorseError) {
    return { code: error.code, message: error.message, status: error.status };
  }
  return { code: "internal_error", message: "internal error", status: 500 };
}

/** A short, non-secret description used for accounts.last_error. */
export function toStoredError(error: unknown): string {
  if (error instanceof WorseError) return `${error.code}: ${error.message}`.slice(0, 300);
  if (error instanceof Error && /timeout/i.test(error.message)) return "provider_timeout";
  return "internal_error";
}
