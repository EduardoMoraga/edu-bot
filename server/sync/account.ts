import { ACCOUNT_SYNC_PROVIDER_NAMES as PROVIDER_NAMES, type AccountSyncConnected, type AccountSyncMerged, type AccountSyncErrorCode, type AccountSyncHandoffCheck, type AccountSyncPoll, type AccountSyncPolicy, type AccountSyncProvider, type AccountSyncSignIn, type AccountSyncStatus, type AccountSyncView, type KeyHandoffAsked, type KeyHandoffCollected, type KeyHandoffRequest } from "../../shared/account-sync.ts";
import type { AccountSyncSecrets, VaultStore } from "../vault-store.ts";
import type { GitHubHosts } from "./github.ts";
import { gitHubProvider, NO_GITHUB_APP } from "./github-signin.ts";
import { googleProvider } from "./google-drive.ts";
import type { GoogleHosts } from "./google-signin.ts";
import { BadHandoff, handoffKeyPair, keyGiver } from "./key-handoff.ts";
import type { LocalDeps } from "./local.ts";
import { BadRecoveryPhrase, parseRecoveryPhrase, recoveryPhrase } from "./phrase.ts";
import { duplicateBots, duplicateKey, mergeBots, mergeable } from "./merge-bots.ts";
import { BadSyncFile, type EntityKey } from "./records.ts";
import { ProviderError, providerCode, type ProviderSecret, type SyncAccount, type SyncProvider } from "./provider.ts";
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
  github?: { hosts?: GitHubHosts; clientId?: string; repo?: string };
  google?: { hosts?: GoogleHosts; clientId?: string; clientSecret?: string; signInMs?: number };
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  times?: typeof RUNNER_TIMES;
  /** Deletes a bot as the app does; the store's own delete where not given. */
  deleteBot?: (id: string) => unknown;
  /** This data folder's environment id, which its manifest tells the person's other computers. */
  environmentId?: string;
  /** This computer's own other computers, read from Tailscale here; absent where Tailscale is not looked at. */
  tailnetPeers?: () => Promise<TailnetPeer[]>;
}

export const PEER_PATH = "/api/account-sync-peer";
const PEER_MS = 10_000;

const connectFirst = () => new AccountSyncRefusal(409, "connect-first", "Connect an account first.");
const NOT_SET_UP: Record<AccountSyncProvider, string> = { github: NO_GITHUB_APP, google: "Sign-in with Google is not set up in this Edu Bot yet." };

const keyOf = (held: AccountSyncSecrets): SyncKey | null => (held.key ? syncKey(Buffer.from(held.key, "hex")) : null);

function heldStatus(held: AccountSyncSecrets | null): AccountSyncStatus {
  if (!held?.label) return { state: "off" };
  if (!held.token) return { state: "signed-out" };
  return held.key ? { state: "ok", lastOkAt: null } : { state: "key-needed" };
}

/** The code of a sync that stopped, or null for a failure nobody planned for. */
function stoppedCode(error: unknown): AccountSyncErrorCode | null {
  if (error instanceof ProviderError) return providerCode(error);
  if (error instanceof SyncFormatTooNew) return "format-too-new";
  return [TransportRefused, BadSyncFile, SealError].some((kind) => error instanceof kind) ? "bad-data" : null;
}

/** Account sync on this computer: the sign-in with one provider, the sync key, and the runner. Until someone connects, it
 * reads the Vault once and changes nothing. */
export function createAccountSync(deps: AccountSyncDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.warn(line));
  const send = deps.fetch ?? fetch;
  const folder = new SyncFolder(deps.dataDir);
  const shared = { fetch: deps.fetch, sleep: deps.sleep, now };
  const providers: Record<AccountSyncProvider, SyncProvider> = { github: gitHubProvider({ ...deps.github, ...shared }), google: googleProvider({ ...deps.google, ...shared }) };
  let signingIn: AccountSyncProvider | null = null;
  let connection: { token: string; transport: SyncTransport } | null = null;
  let generation = 0;
  let status = heldStatus(deps.vault.accountSync());
  let asking: { name: string; address: string; id: string; expiresAt: number; pair: ReturnType<typeof handoffKeyPair> } | null = null;

  const giver = keyGiver({
    now, log,
    held: () => {
      const held = deps.vault.accountSync();
      return held?.token && held.key && held.accountId !== undefined ? { key: Buffer.from(held.key, "hex"), provider: held.provider, accountId: held.accountId } : null;
    },
  });

  /** A renewed sign-in replaces the one it renewed, in the Vault and in the open connection, and never one that was
   * disconnected or replaced since. */
  function keepRenewed(renewed: ProviderSecret, replaced: string): void {
    const held = deps.vault.accountSync();
    if (held?.token === replaced) {
      const { renew: _old, ...rest } = held;
      deps.vault.setAccountSync({ ...rest, token: renewed.token, ...(renewed.renew ? { renew: renewed.renew } : {}) });
    }
    if (connection?.token === replaced) connection.token = renewed.token;
  }

  const open = (provider: AccountSyncProvider, secret: ProviderSecret) => providers[provider].open(secret, folder.device().id, keepRenewed);
  const secretOf = (held: AccountSyncSecrets & { token: string }): ProviderSecret => ({ token: held.token, ...(held.renew ? { renew: held.renew } : {}) });

  async function transportFor(held: AccountSyncSecrets & { token: string }): Promise<SyncTransport> {
    if (connection?.token !== held.token) connection = { token: held.token, transport: (await open(held.provider, secretOf(held))).transport };
    return connection.transport;
  }

  function setStatus(next: AccountSyncStatus): void {
    if (next.state === "error" && (status.state !== "error" || status.message !== next.message)) log(`account sync: ${next.message}`);
    if (next.state === "offline" && status.state !== "offline") log(`account sync: ${PROVIDER_NAMES[deps.vault.accountSync()?.provider ?? "github"]} cannot be reached; trying again later`);
    status = next;
  }

  function failed(error: unknown, held: AccountSyncSecrets): RunOutcome {
    if (error instanceof ProviderError && error.trouble === "signed-out") {
      const { token: _gone, renew: _renew, ...kept } = held;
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
    if (error instanceof ProviderError && error.trouble === "offline") {
      setStatus(status.state === "offline" ? status : { state: "offline", since: now() });
      return { kind: "failed" };
    }
    const code = stoppedCode(error);
    if (!code) log(`account sync: ${error instanceof Error ? error.name : "error"}: ${error instanceof Error ? error.message : String(error)}`);
    setStatus(code ? { state: "error", code, message: (error as Error).message } : { state: "error", code: "unexpected", message: "Sync stopped because of an unexpected problem; it tries again later." });
    return { kind: "failed", retryAt: error instanceof ProviderError ? error.retryAt : undefined };
  }

  async function attempt(): Promise<RunOutcome> {
    const held = deps.vault.accountSync();
    const key = held && keyOf(held);
    if (!held?.token || !key) { status = heldStatus(held); return { kind: "idle" }; }
    const started = generation;
    try {
      await syncOnce({ ...deps.local, transport: await transportFor({ ...held, token: held.token }), key, ...(deps.environmentId ? { environmentId: deps.environmentId } : {}) });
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

  /** Another account, or another provider, starts clean: this computer forgets what it synced and the key, and keeps its
   * own data, so its first sync sends everything to the new place. */
  function heldFor(account: SyncAccount): AccountSyncSecrets | null {
    const held = deps.vault.accountSync();
    if (!held || (held.provider === account.provider && (held.accountId === undefined || held.accountId === account.id))) return held;
    folder.forgetSynced();
    return null;
  }

  async function connect(provider: AccountSyncProvider, secret: ProviderSecret): Promise<AccountSyncConnected> {
    let opened: Awaited<ReturnType<typeof open>>;
    try {
      opened = await open(provider, secret);
    } catch (error) {
      if (error instanceof ProviderError && error.trouble === "signed-out") throw new AccountSyncRefusal(400, "token-refused", `${PROVIDER_NAMES[provider]} did not accept this sign-in.`);
      throw error;
    }
    const held = heldFor(opened.account);
    const { key, made } = await settleKey(opened.transport, held ? keyOf(held) : null);
    deps.vault.setAccountSync({ provider, token: secret.token, ...(secret.renew ? { renew: secret.renew } : {}), label: opened.account.label, accountId: opened.account.id, ...(key ? { key: key.toString("hex") } : {}) });
    generation++;
    connection = { token: secret.token, transport: opened.transport };
    setStatus(key ? { state: "ok", lastOkAt: null } : { state: "key-needed" });
    if (key) runner.start();
    return { state: "connected", view: view(), ...(made && key ? { phrase: recoveryPhrase(key) } : {}) };
  }

  /** Keeps `key` only when it opens the synced data, then starts syncing with it. */
  async function adoptKey(held: AccountSyncSecrets & { token: string }, key: SyncKey): Promise<boolean> {
    const transport = await transportFor(held);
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

  function keyNeeded(): AccountSyncSecrets & { token: string; accountId: string } {
    const held = deps.vault.accountSync();
    if (!held?.token || held.accountId === undefined) throw connectFirst();
    if (held.key) throw new AccountSyncRefusal(409, "bad-request", "This computer already holds the sync key.");
    return { ...held, token: held.token, accountId: held.accountId };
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

  function cancelSignIns(): void {
    for (const provider of Object.values(providers)) provider.signIn?.cancel();
    signingIn = null;
  }

  const PEER_CODES = new Set<string>(["handoff-no-key", "handoff-other-account", "handoff-not-trusted", "handoff-busy"]);

  function view(): AccountSyncView {
    const peers = folder.peers();
    const environments = folder.peerEnvironments();
    const held = deps.vault.accountSync();
    return {
      status, account: held?.label ? { provider: held.provider, label: held.label } : null, device: folder.heldDevice(), policy: folder.policy(),
      providers: { google: providers.google.signIn !== null, github: providers.github.signIn !== null },
      devices: Object.entries(peers).map(([id, name]) => ({ id, name, ...(environments[id] ? { environmentId: environments[id] } : {}) })).sort((a, b) => a.name.localeCompare(b.name)),
      notices: folder.notices().map((notice) => ({ id: notice.copy, name: notice.name, device: notice.device, at: notice.at })),
      duplicates: held?.label && held.key ? duplicateBots(deps.local.store, folder.keptApart()) : [],
      keyAsks: giver.pending(),
      asking: asking && now() < asking.expiresAt ? { name: asking.name, expiresAt: asking.expiresAt } : null,
    };
  }

  return {
    view,

    /** Starts signing in with `provider`, ending any sign-in still open. */
    async startSignIn(provider: AccountSyncProvider, language?: string): Promise<AccountSyncSignIn> {
      const signIn = providers[provider].signIn;
      if (!signIn) throw new AccountSyncRefusal(409, "not-set-up", NOT_SET_UP[provider]);
      cancelSignIns();
      signingIn = provider;
      return signIn.start(language);
    },

    async pollSignIn(): Promise<AccountSyncPoll> {
      const provider = signingIn;
      if (!provider) return { state: "expired" };
      const polled = await providers[provider].signIn!.poll();
      if (polled.state !== "pending" && signingIn === provider) signingIn = null;
      return polled.state === "signed-in" ? connect(provider, polled.secret) : polled;
    },

    cancelSignIn(): AccountSyncView {
      cancelSignIns();
      return view();
    },

    connectWithToken: (token: string) => connect("github", { token }),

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
      if (!own || !deps.vault.accountSync()?.label) throw connectFirst();
      if (runsOn !== own.id && !(runsOn in folder.peers())) throw new AccountSyncRefusal(400, "unknown-device", "That computer does not sync with this one.");
      const routines = deps.local.routines;
      if (!routines?.listRoutines().some((routine) => routine.id === routineId)) throw new AccountSyncRefusal(404, "unknown-routine", "No such routine on this computer.");
      routines.adopt((held) => held.routines.filter((routine) => routine.id === routineId && routine.runsOn !== runsOn).map((routine) => Object.assign(routine, { runsOn, updatedAt: now() })));
      return view();
    },

    /** Makes same-named bots one, with this computer's newest synced first and again after, so no computer's newest
     * messages are left on a bot that is gone. */
    async mergeBots(keep: string, merge: string[]): Promise<AccountSyncMerged> {
      const held = deps.vault.accountSync();
      if (!held?.token || !held.key) throw connectFirst();
      const store = deps.local.store;
      const named = new Set([keep, ...merge].map((id) => store.bot(id)?.name.trim().toLocaleLowerCase()));
      const unknown = [keep, ...merge].find((id) => !mergeable(store.bot(id)));
      if (unknown) throw new AccountSyncRefusal(400, "unknown-bot", `No bot ${unknown} on this computer.`);
      if (!merge.length || merge.includes(keep) || named.size !== 1) throw new AccountSyncRefusal(400, "bad-request", "Only bots of the same name are made one.");
      await runner.runNow();
      const merged = await mergeBots({ store, routines: deps.local.routines, deleteBot: deps.deleteBot ?? ((id) => store.deleteBot(id)) }, keep, merge);
      await runner.runNow();
      return { view: view(), ...merged };
    },

    keepApart(ids: string[]): AccountSyncView {
      folder.keepApart(duplicateKey(ids));
      return view();
    },

    async syncNow(): Promise<AccountSyncView> {
      const held = deps.vault.accountSync();
      if (!held?.token) throw connectFirst();
      if (!held.key) throw new AccountSyncRefusal(409, "key-first", "Enter the recovery phrase from your other computer first.");
      await runner.runNow();
      return view();
    },

    /** Forgets the sign-in on this computer. The sealed sync key and the account it belongs to stay, and bots, chats and
     * the rest stay as they are. */
    disconnect(): AccountSyncView {
      cancelSignIns();
      const held = deps.vault.accountSync();
      deps.vault.setAccountSync(held?.key ? { provider: held.provider, key: held.key, ...(held.accountId === undefined ? {} : { accountId: held.accountId }) } : null);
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
      const answer = await peerCall<KeyHandoffAsked>(peer.address, "ask", { publicKey: pair.publicKey, provider: held.provider, accountId: held.accountId, name: folder.device().name } satisfies KeyHandoffRequest);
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
