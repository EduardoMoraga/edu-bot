/**
 * Account sync: this computer's bots, chats, memory, skills and routines meet the person's other computers in a private
 * GitHub repo, every file sealed with a sync key that only their computers hold. Served by /api/account-sync on the
 * person's own computer, to its owner only. No answer ever carries the GitHub token or the sync key, except the
 * recovery phrase in the one answer that made the key.
 */

/** Where account sync stands on this computer. */
export type AccountSyncStatus =
  /** Not connected: never, or disconnected. Nothing syncs. */
  | { state: "off" }
  /** GitHub no longer accepts the saved sign-in. Nothing syncs until the person connects again; local data is kept. */
  | { state: "signed-out" }
  /** Connected, and another computer made the synced data: enter its recovery phrase. */
  | { state: "key-needed" }
  /** Connected. `lastOkAt` is when a sync last finished here, null before the first one since Edu Bot started. */
  | { state: "ok"; lastOkAt: number | null }
  /** GitHub could not be reached since `since`; it tries again by itself. */
  | { state: "offline"; since: number }
  /** The last sync stopped; `message` is one plain line. It tries again by itself. */
  | { state: "error"; message: string };

/** `work`: a work computer receives everything and sends only bot definitions, SOUL.md, skills and routines, plus the
 * chats and memory of the bots listed in `chatsFromHere`. */
export interface AccountSyncPolicy { work: boolean; chatsFromHere: string[] }

/** GET /api/account-sync, and the answer of every POST under it. */
export interface AccountSyncView {
  status: AccountSyncStatus;
  /** The GitHub account it signs in as; null when off. */
  login: string | null;
  /** This computer as the other computers see it; null before it first connected. */
  device: { id: string; name: string } | null;
  policy: AccountSyncPolicy;
  /** Sign-in with GitHub's device code works in this build. When false, only a pasted token connects. */
  deviceSignIn: boolean;
}

/** POST /api/account-sync/github/start: the code the person types at `verificationUri`. */
export interface AccountSyncDeviceCode {
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  /** Milliseconds to wait between polls. */
  interval: number;
}

/** POST /api/account-sync/github/poll. */
export type AccountSyncPoll =
  | { state: "pending"; interval: number }
  | { state: "expired" }
  | { state: "denied" }
  | AccountSyncConnected;

/** The answer once GitHub signed this computer in, from a poll or POST /api/account-sync/token. */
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
