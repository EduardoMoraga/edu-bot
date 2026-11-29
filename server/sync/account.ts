import type { AccountSyncConnected, AccountSyncDeviceCode, AccountSyncErrorCode, AccountSyncHandoffCheck, AccountSyncPoll, AccountSyncPolicy, AccountSyncStatus, AccountSyncView, KeyHandoffAsked, KeyHandoffCollected, KeyHandoffRequest } from "../../shared/account-sync.ts";
import type { AccountSyncSecrets, VaultStore } from "../vault-store.ts";
import { GitHubError, gitHubApi, gitHubTransport, gitHubUser, openSyncRepo, type GitHubHosts, type GitHubTrouble } from "./github.ts";
import { deviceSignIn, gitHubClientId, NO_GITHUB_APP } from "./github-signin.ts";
import { BadHandoff, handoffKeyPair, keyGiver } from "./key-handoff.ts";
import type { LocalDeps } from "./local.ts";
import { BadRecoveryPhrase, parseRecoveryPhrase, recoveryPhrase } from "./phrase.ts";
import { BadSyncFile, type EntityKey } from "./records.ts";
import { RUNNER_TIMES, syncRunner, type RunOutcome } from "./runner.ts";
import { keyFits, newSyncKey, SealError, syncKey, type SyncKey } from "./seal.ts";
import { SyncFolder } from "./state.ts";
import { rootFiles, syncOnce, SyncFormatTooNew, WrongSyncKey } from "./sync.ts";
import { KEYCHECK_FILE, TransportRefused, type SyncTransport } from "./transport.ts";

/** A request the person can fix, answered with this status, one plain line and its code. */
export class AccountSyncRefusal extends Error {
  readonly status: 400 | 404 | 409 | 503;
  readonly code: AccountSyncErrorCode;
  constructor(status: AccountSyncRefusal["status"], code: AccountSyncErrorCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** One of the person's own computers on Tailscale with an Edu Bot that takes Tailscale trust, found by this computer. */
export interface TailnetPeer { id: string; name: string; address: string }

export interface AccountSyncDeps {
  dataDir: string;
  local: LocalDeps;
  vault: Pick<VaultStore, "accountSync" | "setAccountSync">;
  hosts?: GitHubHosts;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  clientId?: string;
  log?: (line: string) => void;
  times?: typeof RUNNER_TIMES;
  /** This computer's own other computers, read from Tailscale here; absent where Tailscale is not looked at. */
  tailnetPeers?: () => Promise<TailnetPeer[]>;
}

export const PEER_PATH = "/api/account-sync-peer";
const PEER_MS = 10_000;

export const GITHUB_CODES: Record<GitHubTrouble, AccountSyncErrorCode> = { "signed-out": "signed-out", offline: "offline", "rate-limited": "rate-limited", refused: "github-refused", "public-repo": "repo-public" };
const connectFirst = () => new AccountSyncRefusal(409, "connect-first", "Connect with GitHub first.");

const keyOf = (held: AccountSyncSecrets): SyncKey | null => (held.key ? syncKey(Buffer.from(held.key, "hex")) : null);

function heldStatus(held: AccountSyncSecrets | null): AccountSyncStatus {
  if (!held?.login) return { state: "off" };
  if (!held.token) return { state: "signed-out" };
  return held.key ? { state: "ok", lastOkAt: null } : { state: "key-needed" };
}

/** The code of a sync that stopped, or null for a failure nobody planned for. */
function stoppedCode(error: unknown): AccountSyncErrorCode | null {
  if (error instanceof GitHubError) return GITHUB_CODES[error.trouble];
  if (error instanceof SyncFormatTooNew) return "format-too-new";
  return [TransportRefused, BadSyncFile, SealError].some((kind) => error instanceof kind) ? "bad-data" : null;
}

/** Account sync on this computer: GitHub sign-in, the sync key, and the runner. Until someone connects, it reads the
 * Vault once and changes nothing. */
export function createAccountSync(deps: AccountSyncDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.warn(line));
  const send = deps.fetch ?? fetch;
  const clientId = deps.clientId ?? gitHubClientId();
  const folder = new SyncFolder(deps.dataDir);
  const signIn = clientId ? deviceSignIn({ clientId, hosts: deps.hosts, fetch: deps.fetch, now }) : null;
  let connection: { token: string; transport: SyncTransport } | null = null;
  let generation = 0;
  let status = heldStatus(deps.vault.accountSync());
  let asking: { name: string; address: string; id: string; expiresAt: number; pair: ReturnType<typeof handoffKeyPair> } | null = null;

  const giver = keyGiver({
    now, log,
    held: () => {
      const held = deps.vault.accountSync();
      return held?.token && held.key && held.userId !== undefined ? { key: Buffer.from(held.key, "hex"), userId: held.userId } : null;
    },
  });

  const api = (token: string) => gitHubApi({ token, hosts: deps.hosts, fetch: deps.fetch, sleep: deps.sleep, now });

  async function open(token: string) {
    const github = api(token);
    const user = await gitHubUser(github);
    const repo = await openSyncRepo(github, user.login);
    return { user, transport: gitHubTransport(github, repo, folder.device().id) };
  }

  async function transportFor(token: string): Promise<SyncTransport> {
    if (connection?.token !== token) connection = { token, transport: (await open(token)).transport };
    return connection.transport;
  }

  function setStatus(next: AccountSyncStatus): void {
    if (next.state === "error" && (status.state !== "error" || status.message !== next.message)) log(`account sync: ${next.message}`);
    if (next.state === "offline" && status.state !== "offline") log("account sync: GitHub cannot be reached; trying again later");
    status = next;
  }

  function failed(error: unknown, held: AccountSyncSecrets): RunOutcome {
    if (error instanceof GitHubError && error.trouble === "signed-out") {
      const { token: _gone, ...kept } = held;
      deps.vault.setAccountSync(kept);
      connection = null;
      setStatus({ state: "signed-out" });
      return { kind: "idle" };
    }
    if (error instanceof WrongSyncKey) {
      const { key: _gone, ...kept } = held;
      deps.vault.setAccountSync(kept);
      setStatus({ state: "key-needed" });
      return { kind: "idle" };
    }
    if (error instanceof GitHubError && error.trouble === "offline") {
      setStatus(status.state === "offline" ? status : { state: "offline", since: now() });
      return { kind: "failed" };
    }
    const code = stoppedCode(error);
    if (!code) log(`account sync: ${error instanceof Error ? error.name : "error"}: ${error instanceof Error ? error.message : String(error)}`);
    setStatus(code ? { state: "error", code, message: (error as Error).message } : { state: "error", code: "unexpected", message: "Sync stopped because of an unexpected problem; it tries again later." });
    return { kind: "failed", retryAt: error instanceof GitHubError ? error.retryAt : undefined };
  }

  async function attempt(): Promise<RunOutcome> {
    const held = deps.vault.accountSync();
    const key = held && keyOf(held);
    if (!held?.token || !key) { status = heldStatus(held); return { kind: "idle" }; }
    const started = generation;
    try {
      await syncOnce({ ...deps.local, transport: await transportFor(held.token), key });
      if (started === generation) setStatus({ state: "ok", lastOkAt: now() });
      return { kind: "ok" };
    } catch (error) {
      return started === generation ? failed(error, held) : { kind: "idle" };
    }
  }

  const runner = syncRunner(attempt, { now, times: deps.times });

  async function settleKey(transport: SyncTransport, kept: SyncKey | null): Promise<{ key: SyncKey | null; made: boolean }> {
    await transport.list();
    const check = await transport.read(KEYCHECK_FILE);
    if (check) return { key: kept && keyFits(kept, KEYCHECK_FILE, check) ? kept : null, made: false };
    const key = kept ?? newSyncKey();
    try {
      await transport.writeOwn(rootFiles(key));
    } catch (error) {
      if (error instanceof TransportRefused) return settleKey(transport, kept);
      throw error;
    }
    return { key, made: kept === null };
  }

  /** Another GitHub account starts clean: this computer forgets what it synced and the key, and keeps its own data, so
   * its first sync sends everything to the new account. */
  function heldFor(userId: number): AccountSyncSecrets | null {
    const held = deps.vault.accountSync();
    if (held?.userId === undefined || held.userId === userId) return held;
    folder.forgetSynced();
    return null;
  }

  async function connect(token: string): Promise<AccountSyncConnected> {
    let opened: Awaited<ReturnType<typeof open>>;
    try {
      opened = await open(token);
    } catch (error) {
      if (error instanceof GitHubError && error.trouble === "signed-out") throw new AccountSyncRefusal(400, "token-refused", "GitHub did not accept this sign-in.");
      throw error;
    }
    const held = heldFor(opened.user.id);
    const { key, made } = await settleKey(opened.transport, held ? keyOf(held) : null);
    deps.vault.setAccountSync({ token, login: opened.user.login, userId: opened.user.id, ...(key ? { key: key.toString("hex") } : {}) });
    generation++;
    connection = { token, transport: opened.transport };
    setStatus(key ? { state: "ok", lastOkAt: null } : { state: "key-needed" });
    if (key) runner.start();
    return { state: "connected", view: view(), ...(made && key ? { phrase: recoveryPhrase(key) } : {}) };
  }

  /** Keeps `key` only when it opens the synced data, then starts syncing with it. */
  async function adoptKey(held: AccountSyncSecrets & { token: string }, key: SyncKey): Promise<boolean> {
    const transport = await transportFor(held.token);
    await transport.list();
    const check = await transport.read(KEYCHECK_FILE);
    if (!check || !keyFits(key, KEYCHECK_FILE, check)) return false;
    deps.vault.setAccountSync({ ...held, key: key.toString("hex") });
    asking = null;
    generation++;
    setStatus({ state: "ok", lastOkAt: null });
    runner.start();
    return true;
  }

  function keyNeeded(): AccountSyncSecrets & { token: string; userId: number } {
    const held = deps.vault.accountSync();
    if (!held?.token || held.userId === undefined) throw connectFirst();
    if (held.key) throw new AccountSyncRefusal(409, "bad-request", "This computer already holds the sync key.");
    return { ...held, token: held.token, userId: held.userId };
  }

  async function peerCall<T>(address: string, action: string, body: unknown): Promise<{ status: number; body: T & { code?: string } }> {
    try {
      const response = await send(`${address}${PEER_PATH}/${action}`, { method: "POST", redirect: "error", cache: "no-store", credentials: "omit",
        headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(PEER_MS) });
      return { status: response.status, body: await response.json() as T & { code?: string } };
    } catch {
      throw new AccountSyncRefusal(503, "handoff-unreachable", "That computer cannot be reached right now.");
    }
  }

  const PEER_CODES = new Set<string>(["handoff-no-key", "handoff-other-account", "handoff-not-trusted", "handoff-busy"]);

  function view(): AccountSyncView {
    const peers = folder.peers();
    return {
      status, login: deps.vault.accountSync()?.login ?? null, device: folder.heldDevice(), policy: folder.policy(), deviceSignIn: signIn !== null,
      devices: Object.entries(peers).map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
      notices: folder.notices().map((notice) => ({ id: notice.copy, name: notice.name, device: notice.device, at: notice.at })),
      keyAsks: giver.pending(),
      asking: asking && now() < asking.expiresAt ? { name: asking.name, expiresAt: asking.expiresAt } : null,
    };
  }

  return {
    view,

    async startSignIn(): Promise<AccountSyncDeviceCode> {
      if (!signIn) throw new AccountSyncRefusal(409, "not-set-up", NO_GITHUB_APP);
      return signIn.start();
    },

    async pollSignIn(): Promise<AccountSyncPoll> {
      if (!signIn) throw new AccountSyncRefusal(409, "not-set-up", NO_GITHUB_APP);
      const polled = await signIn.poll();
      return polled.state === "signed-in" ? connect(polled.token) : polled;
    },

    connectWithToken: (token: string) => connect(token),

    async enterKey(phrase: string): Promise<AccountSyncView> {
      const held = deps.vault.accountSync();
      if (!held?.token) throw connectFirst();
      let key: SyncKey;
      try {
        key = parseRecoveryPhrase(phrase);
      } catch (error) {
        if (error instanceof BadRecoveryPhrase) throw new AccountSyncRefusal(400, error.code, error.message);
        throw error;
      }
      if (!await adoptKey({ ...held, token: held.token }, key)) throw new AccountSyncRefusal(400, "phrase-wrong", "This recovery phrase does not open your synced data.");
      return view();
    },

    setPolicy(policy: AccountSyncPolicy): AccountSyncView {
      const unknown = policy.chatsFromHere.find((botId) => !deps.local.store.bot(botId));
      if (unknown) throw new AccountSyncRefusal(400, "unknown-bot", `No bot ${unknown} on this computer.`);
      folder.setPolicy(policy);
      return view();
    },

    dismissNotice(id: string): AccountSyncView {
      folder.dismissNotice(id as EntityKey);
      return view();
    },

    /** The one computer that runs a routine: this one, or another that syncs with it. */
    placeRoutine(routineId: string, runsOn: string): AccountSyncView {
      const own = folder.heldDevice();
      if (!own || !deps.vault.accountSync()?.login) throw connectFirst();
      if (runsOn !== own.id && !(runsOn in folder.peers())) throw new AccountSyncRefusal(400, "unknown-device", "That computer does not sync with this one.");
      const routines = deps.local.routines;
      if (!routines?.listRoutines().some((routine) => routine.id === routineId)) throw new AccountSyncRefusal(404, "unknown-routine", "No such routine on this computer.");
      routines.adopt((held) => held.routines.filter((routine) => routine.id === routineId && routine.runsOn !== runsOn).map((routine) => Object.assign(routine, { runsOn, updatedAt: now() })));
      return view();
    },

    async syncNow(): Promise<AccountSyncView> {
      const held = deps.vault.accountSync();
      if (!held?.token) throw connectFirst();
      if (!held.key) throw new AccountSyncRefusal(409, "key-first", "Enter the recovery phrase from your other computer first.");
      await runner.runNow();
      return view();
    },

    /** Forgets the GitHub sign-in on this computer. The sealed sync key and the account it belongs to stay, and bots,
     * chats and the rest stay as they are. */
    disconnect(): AccountSyncView {
      signIn?.cancel();
      const { key, userId } = deps.vault.accountSync() ?? {};
      deps.vault.setAccountSync(key ? { key, ...(userId === undefined ? {} : { userId }) } : null);
      connection = null;
      asking = null;
      generation++;
      status = { state: "off" };
      return view();
    },

    async handoffComputers(): Promise<{ computers: Array<{ id: string; name: string }> }> {
      keyNeeded();
      const peers = await deps.tailnetPeers?.() ?? [];
      return { computers: peers.map(({ id, name }) => ({ id, name })) };
    },

    /** Asks one of the person's own computers for the key, with a fresh key pair that never leaves this process. */
    async askKey(computer: string): Promise<AccountSyncView> {
      const held = keyNeeded();
      const peer = (await deps.tailnetPeers?.() ?? []).find((candidate) => candidate.id === computer);
      if (!peer) throw new AccountSyncRefusal(404, "handoff-unknown-computer", "That computer is not one of yours on Tailscale with Edu Bot open.");
      const pair = handoffKeyPair();
      const answer = await peerCall<KeyHandoffAsked>(peer.address, "ask", { publicKey: pair.publicKey, userId: held.userId, name: folder.device().name } satisfies KeyHandoffRequest);
      if (answer.status !== 200 || typeof answer.body.id !== "string") {
        const code = PEER_CODES.has(String(answer.body.code)) ? answer.body.code as AccountSyncErrorCode : "handoff-not-trusted";
        throw new AccountSyncRefusal(409, code, `${peer.name} did not take the ask.`);
      }
      asking = { name: peer.name, address: peer.address, id: answer.body.id, expiresAt: Math.min(answer.body.expiresAt, now() + 5 * 60_000), pair };
      return view();
    },

    async checkAsk(): Promise<AccountSyncHandoffCheck> {
      const held = keyNeeded();
      const ask = asking;
      if (!ask) return { state: "expired", view: view() };
      if (now() >= ask.expiresAt) { asking = null; return { state: "expired", view: view() }; }
      const answer = await peerCall<KeyHandoffCollected>(ask.address, "collect", { id: ask.id });
      const collected = answer.body;
      if (answer.status === 200 && collected.state === "waiting") return { state: "waiting", view: view() };
      asking = null;
      if (answer.status !== 200 || collected.state !== "given") return { state: answer.status === 200 && collected.state === "denied" ? "denied" : "expired", view: view() };
      let key: SyncKey;
      try {
        key = syncKey(ask.pair.open(collected.sealed, ask.id));
      } catch (error) {
        if (error instanceof BadHandoff) throw new AccountSyncRefusal(400, "handoff-wrong-key", error.message);
        throw error;
      }
      if (!await adoptKey(held, key)) throw new AccountSyncRefusal(400, "handoff-wrong-key", "The key that came back does not open your synced data.");
      return { state: "got", view: view() };
    },

    answerAsk(id: string, give: boolean): AccountSyncView {
      if (!giver.answer(id, give)) throw new AccountSyncRefusal(404, "handoff-gone", "That ask is no longer waiting.");
      return view();
    },

    /** The other computer's side, for the peer route once Tailscale vouched for `node`. */
    giver,

    start(): void {
      const held = deps.vault.accountSync();
      if (held?.token && held.key) runner.start();
    },
    turnEnded: () => runner.turnEnded(),
    close: () => runner.close(),
  };
}

export type AccountSync = ReturnType<typeof createAccountSync>;
