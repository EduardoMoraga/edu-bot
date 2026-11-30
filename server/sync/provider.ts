import type { AccountSyncErrorCode, AccountSyncProvider, AccountSyncSignIn } from "../../shared/account-sync.ts";
import type { SyncTransport } from "./transport.ts";

export type ProviderTrouble = "signed-out" | "offline" | "rate-limited" | "refused" | "public-repo";

/** Every failure talking to a provider. Messages are one plain line and never hold a token. */
export class ProviderError extends Error {
  readonly provider: AccountSyncProvider;
  readonly trouble: ProviderTrouble;
  readonly retryAt: number | undefined;
  constructor(provider: AccountSyncProvider, trouble: ProviderTrouble, message: string, retryAt?: number) {
    super(message);
    this.provider = provider;
    this.trouble = trouble;
    this.retryAt = retryAt;
  }
}

export function providerCode(error: ProviderError): AccountSyncErrorCode {
  if (error.trouble === "refused") return error.provider === "google" ? "google-refused" : "github-refused";
  return error.trouble === "public-repo" ? "repo-public" : error.trouble;
}

/** The account a provider signed in: `id` is its stable id there (GitHub's user id, Google's `sub`), `label` what the
 * person reads (the login, the email). */
export interface SyncAccount { provider: AccountSyncProvider; id: string; label: string }

export type SignInPoll =
  | { state: "pending"; interval: number }
  | { state: "signed-in"; secret: string }
  | { state: "expired" }
  | { state: "denied" };

/** One sign-in at a time: `start` drops the one before, and `poll` answers "pending" until it ends. */
export interface ProviderSignIn {
  start(language?: string): Promise<AccountSyncSignIn>;
  poll(): Promise<SignInPoll>;
  cancel(): void;
}

export interface SyncProvider {
  readonly id: AccountSyncProvider;
  /** Null when this build has no app registered for it. */
  readonly signIn: ProviderSignIn | null;
  /** `secret` is what the Vault keeps for it: GitHub's token, Google's refresh token. */
  open(secret: string, device: string): Promise<{ account: SyncAccount; transport: SyncTransport }>;
}
