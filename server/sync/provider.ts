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

/** What the Vault keeps for a sign-in: GitHub's token or Google's refresh token. `renew` is there when GitHub's token
 * expires: its refresh token and when the token expires. GitHub replaces both on every renewal, so the old ones stop working. */
export interface ProviderSecret { token: string; renew?: { refresh: string; expiresAt: number } }

export type SignInPoll =
  | { state: "pending"; interval: number }
  | { state: "signed-in"; secret: ProviderSecret }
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
  /** `keep` is told every renewed secret, with the token it replaces, so the Vault keeps the one that still works. */
  open(secret: ProviderSecret, device: string, keep?: (renewed: ProviderSecret, replaced: string) => void): Promise<{ account: SyncAccount; transport: SyncTransport }>;
}
