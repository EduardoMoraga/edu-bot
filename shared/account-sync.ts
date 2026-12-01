/**
 * Account sync: this computer's bots, chats, memory, skills and routines meet the person's other computers in the account
 * they sign in with (a hidden app folder in their Google Drive, or a private GitHub repo), every file sealed with a sync
 * key that only their computers hold. Served by /api/account-sync on the person's own computer, to its owner only. No
 * answer ever carries a provider token or the sync key, except the recovery phrase in the one answer that made the key.
 */

/** Where the synced data lives, and the account that signs in to it. One per install. */
export type AccountSyncProvider = "google" | "github";
/** Each provider's name as people read it, the same in every language. */
export const ACCOUNT_SYNC_PROVIDER_NAMES: Record<AccountSyncProvider, string> = { google: "Google", github: "GitHub" };

/** Where account sync stands on this computer. */
export type AccountSyncStatus =
  /** Not connected: never, or disconnected. Nothing syncs. */
  | { state: "off" }
  /** The provider no longer accepts the saved sign-in. Nothing syncs until the person connects again; local data is kept. */
  | { state: "signed-out" }
  /** Connected, and another computer made the synced data: enter its recovery phrase. */
  | { state: "key-needed" }
  /** Connected. `lastOkAt` is when a sync last finished here, null before the first one since Edu Bot started. */
  | { state: "ok"; lastOkAt: number | null }
  /** The provider could not be reached since `since`; it tries again by itself. */
  | { state: "offline"; since: number }
  /** The last sync stopped; `message` is one plain English line, and `code` says which. It tries again by itself. */
  | { state: "error"; code: AccountSyncErrorCode; message: string };

/** Why a request or a sync was refused. Every refusal answers `{ error, code }`: `error` is one plain English line, and an
 * app shows `code` in the person's own language. */
export type AccountSyncErrorCode =
  | "bad-request"
  | "not-set-up"
  | "token-refused"
  | "connect-first"
  | "key-first"
  | "phrase-length"
  | "phrase-typo"
  | "phrase-wrong"
  | "unknown-bot"
  | "unknown-routine"
  | "unknown-device"
  | "offline"
  | "rate-limited"
  | "signed-out"
  | "github-refused"
  | "google-refused"
  | "repo-public"
  | "format-too-new"
  | "bad-data"
  | "unexpected"
  | "handoff-unknown-computer"
  | "handoff-unreachable"
  | "handoff-no-key"
  | "handoff-other-account"
  | "handoff-not-trusted"
  | "handoff-busy"
  | "handoff-gone"
  | "handoff-wrong-key";

/** A "(desde X)" copy that sync made because one thing was changed on two computers at once. `id` dismisses it. */
export interface AccountSyncNotice { id: string; name: string; device: string; at: number }

/** Bots with one name: each with its conversations that hold messages and when it was last used (null: never). */
export interface AccountSyncDuplicate { name: string; bots: Array<{ id: string; name: string; title?: string; chats: number; lastAt: number | null }> }

/** POST /api/account-sync/merge: `merge` become part of `keep`, which keeps its name, instructions and settings. */
export interface AccountSyncMergeRequest { keep: string; merge: string[] }
/** POST /api/account-sync/duplicates/dismiss: these bots stay apart, and are not offered as one again on this computer. */
export interface AccountSyncKeepApartRequest { ids: string[] }
/** What a merge carried over to the kept bot. */
export interface AccountSyncMerged { view: AccountSyncView; chats: number; memory: number; skills: number; routines: number; rooms: number }

/** Another computer asking this one for the sync key, until the person answers or `expiresAt`. */
export interface AccountSyncKeyAsk { id: string; name: string; expiresAt: number }

/** `work`: a work computer receives everything and sends only bot definitions, SOUL.md, skills and routines, plus the
 * chats and memory of the bots listed in `chatsFromHere`. */
export interface AccountSyncPolicy { work: boolean; chatsFromHere: string[] }

/** GET /api/account-sync, and the answer of every POST under it. */
export interface AccountSyncView {
  status: AccountSyncStatus;
  /** The account it signs in as: the email for Google, the login for GitHub. Null when off. */
  account: { provider: AccountSyncProvider; label: string } | null;
  /** This computer as the other computers see it; null before it first connected. */
  device: { id: string; name: string } | null;
  policy: AccountSyncPolicy;
  /** The sign-ins this build has an app registered for. GitHub without one still connects with a pasted token. */
  providers: Record<AccountSyncProvider, boolean>;
  /** The other computers that sync with this one, as their last sync named them; `environmentId` once one said it. */
  devices: Array<{ id: string; name: string; environmentId?: string }>;
  notices: AccountSyncNotice[];
  /** Bots of the same name, one from each computer, offered as one while this computer syncs. */
  duplicates: AccountSyncDuplicate[];
  /** Asks for the sync key that wait for the person's answer on this computer. */
  keyAsks: AccountSyncKeyAsk[];
  /** This computer's own ask for the key, until the other computer answers it. */
  asking: { name: string; expiresAt: number } | null;
}

/** POST /api/account-sync/signin/start. `language`: the app's language, for the page Google's sign-in comes back to. */
export interface AccountSyncSignInRequest { provider: AccountSyncProvider; language?: string }

/** The answer to POST /api/account-sync/signin/start. Poll /signin/poll every `interval` milliseconds until `expiresAt`;
 * POST /signin/cancel stops it. */
export type AccountSyncSignIn =
  /** The code the person types at `verificationUri`. */
  | { provider: "github"; userCode: string; verificationUri: string; expiresAt: number; interval: number }
  /** Google's sign-in page, opened in the system browser; it comes back to this computer by itself. */
  | { provider: "google"; authUrl: string; expiresAt: number; interval: number };

/** POST /api/account-sync/signin/poll. */
export type AccountSyncPoll =
  | { state: "pending"; interval: number }
  | { state: "expired" }
  | { state: "denied" }
  | AccountSyncConnected;

/** The answer once the provider signed this computer in, from a poll or POST /api/account-sync/token. */
export interface AccountSyncConnected {
  state: "connected";
  view: AccountSyncView;
  /** The new sync key as a recovery phrase, only in the one answer that made the key: shown once, kept by the person. */
  phrase?: string;
}

/** POST /api/account-sync/token: a GitHub token the person made, with access to a private repo named `edu-bot-sync`. */
export interface AccountSyncTokenRequest { token: string }
/** POST /api/account-sync/key: the recovery phrase another computer showed. */
export interface AccountSyncKeyRequest { phrase: string }
/** POST /api/account-sync/policy. */
export type AccountSyncPolicyRequest = AccountSyncPolicy;
/** POST /api/account-sync/notices/dismiss. */
export interface AccountSyncDismissRequest { id: string }
/** POST /api/account-sync/routine: the computer that runs a routine, by its `devices` id or this computer's own. */
export interface AccountSyncRoutineRequest { routineId: string; runsOn: string }

/** GET /api/account-sync/handoff: the person's own computers on Tailscale whose Edu Bot can be asked for the key. */
export interface AccountSyncHandoffComputers { computers: Array<{ id: string; name: string }> }
/** POST /api/account-sync/handoff/ask: ask one of those computers, by id, for the sync key. */
export interface AccountSyncHandoffAsk { computer: string }
/** POST /api/account-sync/handoff/check: where this computer's ask stands; `got` once the key arrived and opens the data. */
export interface AccountSyncHandoffCheck { state: "waiting" | "got" | "denied" | "expired"; view: AccountSyncView }
/** POST /api/account-sync/handoff/answer, on the computer that was asked. */
export interface AccountSyncHandoffAnswer { id: string; give: boolean }

/**
 * Between two of the person's own computers, over Tailscale only, at /api/account-sync-peer. The asker sends a fresh X25519
 * public key, and the sync key comes back sealed to it, so nothing on the way can read it.
 */
export interface KeyHandoffRequest {
  /** The asker's fresh X25519 public key, raw, base64url. */
  publicKey: string;
  /** The account the asker is signed in as, by provider and its stable id there; the computer asked must be signed in
   * as the same one. */
  provider: AccountSyncProvider;
  accountId: string;
  name: string;
}
/** POST /api/account-sync-peer/ask. */
export interface KeyHandoffAsked { id: string; expiresAt: number }
/** POST /api/account-sync-peer/collect `{ id }`. */
export type KeyHandoffCollected =
  | { state: "waiting" | "denied" | "expired" }
  | { state: "given"; sealed: SealedSyncKey };
/** The 32-byte sync key under AES-256-GCM, keyed by HKDF-SHA256 of the X25519 secret between `publicKey` and the asker's
 * key. Every field is base64url. */
export interface SealedSyncKey { publicKey: string; salt: string; nonce: string; box: string }
