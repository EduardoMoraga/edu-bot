import type { AccountSyncConnected, AccountSyncDeviceCode, AccountSyncPoll, AccountSyncPolicy, AccountSyncStatus, AccountSyncView } from "../../shared/account-sync.ts";
import type { AccountSyncSecrets, VaultStore } from "../vault-store.ts";
import { GitHubError, gitHubApi, gitHubTransport, gitHubUser, openSyncRepo, type GitHubHosts } from "./github.ts";
import { deviceSignIn, gitHubClientId, NO_GITHUB_APP } from "./github-signin.ts";
import type { LocalDeps } from "./local.ts";
import { BadRecoveryPhrase, parseRecoveryPhrase, recoveryPhrase } from "./phrase.ts";
import { BadSyncFile } from "./records.ts";
import { RUNNER_TIMES, syncRunner, type RunOutcome } from "./runner.ts";
import { keyFits, newSyncKey, SealError, syncKey, type SyncKey } from "./seal.ts";
import { SyncFolder } from "./state.ts";
import { rootFiles, syncOnce, SyncFormatTooNew, WrongSyncKey } from "./sync.ts";
import { KEYCHECK_FILE, TransportRefused, type SyncTransport } from "./transport.ts";

/** A request the person can fix, answered with this status and one plain line. */
export class AccountSyncRefusal extends Error {
  readonly status: 400 | 409;
  constructor(status: 400 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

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
}

const CONNECT_FIRST = "Connect with GitHub first.";
const SYNC_ERRORS = [SyncFormatTooNew, TransportRefused, BadSyncFile, SealError];

const keyOf = (held: AccountSyncSecrets): SyncKey | null => (held.key ? syncKey(Buffer.from(held.key, "hex")) : null);

function heldStatus(held: AccountSyncSecrets | null): AccountSyncStatus {
  if (!held?.login) return { state: "off" };
  if (!held.token) return { state: "signed-out" };
  return held.key ? { state: "ok", lastOkAt: null } : { state: "key-needed" };
}

/** Account sync on this computer: GitHub sign-in, the sync key, and the runner. Until someone connects, it reads the
 * Vault once and changes nothing. */
export function createAccountSync(deps: AccountSyncDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.warn(line));
  const clientId = deps.clientId ?? gitHubClientId();
  const folder = new SyncFolder(deps.dataDir);
  const signIn = clientId ? deviceSignIn({ clientId, hosts: deps.hosts, fetch: deps.fetch, now }) : null;
  let connection: { token: string; transport: SyncTransport } | null = null;
  let generation = 0;
  let status = heldStatus(deps.vault.accountSync());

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
    const known = error instanceof GitHubError || SYNC_ERRORS.some((kind) => error instanceof kind);
    if (!known) log(`account sync: ${error instanceof Error ? error.name : "error"}: ${error instanceof Error ? error.message : String(error)}`);
    setStatus({ state: "error", message: known ? (error as Error).message : "Sync stopped because of an unexpected problem; it tries again later." });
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

  async function connect(token: string): Promise<AccountSyncConnected> {
    let opened: Awaited<ReturnType<typeof open>>;
    try {
      opened = await open(token);
    } catch (error) {
      if (error instanceof GitHubError && error.trouble === "signed-out") throw new AccountSyncRefusal(400, "GitHub did not accept this sign-in.");
      throw error;
    }
    const held = deps.vault.accountSync();
    const { key, made } = await settleKey(opened.transport, held ? keyOf(held) : null);
    deps.vault.setAccountSync({ token, login: opened.user.login, userId: opened.user.id, ...(key ? { key: key.toString("hex") } : {}) });
    generation++;
    connection = { token, transport: opened.transport };
    setStatus(key ? { state: "ok", lastOkAt: null } : { state: "key-needed" });
    if (key) runner.start();
    return { state: "connected", view: view(), ...(made && key ? { phrase: recoveryPhrase(key) } : {}) };
  }

  function view(): AccountSyncView {
    return { status, login: deps.vault.accountSync()?.login ?? null, device: folder.heldDevice(), policy: folder.policy(), deviceSignIn: signIn !== null };
  }

  return {
    view,

    async startSignIn(): Promise<AccountSyncDeviceCode> {
      if (!signIn) throw new AccountSyncRefusal(409, NO_GITHUB_APP);
      return signIn.start();
    },

    async pollSignIn(): Promise<AccountSyncPoll> {
      if (!signIn) throw new AccountSyncRefusal(409, NO_GITHUB_APP);
      const polled = await signIn.poll();
      return polled.state === "signed-in" ? connect(polled.token) : polled;
    },

    connectWithToken: (token: string) => connect(token),

    async enterKey(phrase: string): Promise<AccountSyncView> {
      const held = deps.vault.accountSync();
      if (!held?.token) throw new AccountSyncRefusal(409, CONNECT_FIRST);
      let key: SyncKey;
      try {
        key = parseRecoveryPhrase(phrase);
      } catch (error) {
        if (error instanceof BadRecoveryPhrase) throw new AccountSyncRefusal(400, error.message);
        throw error;
      }
      const transport = await transportFor(held.token);
      await transport.list();
      const check = await transport.read(KEYCHECK_FILE);
      if (!check || !keyFits(key, KEYCHECK_FILE, check)) throw new AccountSyncRefusal(400, "This recovery phrase does not open your synced data.");
      deps.vault.setAccountSync({ ...held, key: key.toString("hex") });
      generation++;
      setStatus({ state: "ok", lastOkAt: null });
      runner.start();
      return view();
    },

    setPolicy(policy: AccountSyncPolicy): AccountSyncView {
      const unknown = policy.chatsFromHere.find((botId) => !deps.local.store.bot(botId));
      if (unknown) throw new AccountSyncRefusal(400, `No bot ${unknown} on this computer.`);
      folder.setPolicy(policy);
      return view();
    },

    async syncNow(): Promise<AccountSyncView> {
      const held = deps.vault.accountSync();
      if (!held?.token) throw new AccountSyncRefusal(409, CONNECT_FIRST);
      if (!held.key) throw new AccountSyncRefusal(409, "Enter the recovery phrase from your other computer first.");
      await runner.runNow();
      return view();
    },

    /** Forgets the GitHub sign-in on this computer; the sealed sync key stays, and bots, chats and the rest stay as they are. */
    disconnect(): AccountSyncView {
      signIn?.cancel();
      const key = deps.vault.accountSync()?.key;
      deps.vault.setAccountSync(key ? { key } : null);
      connection = null;
      generation++;
      status = { state: "off" };
      return view();
    },

    start(): void {
      const held = deps.vault.accountSync();
      if (held?.token && held.key) runner.start();
    },
    turnEnded: () => runner.turnEnded(),
    close: () => runner.close(),
  };
}

export type AccountSync = ReturnType<typeof createAccountSync>;
