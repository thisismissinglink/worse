import type { AccountRecord } from "../accounts/types";
import type { Session } from "../sessions/types";

export interface ProviderContext {
  loginUrl?: string;
  userAgent?: string;
}

export interface SessionProvider {
  readonly name: string;
  create(
    account: AccountRecord,
    password: string,
    context?: ProviderContext,
  ): Promise<Session>;
}
