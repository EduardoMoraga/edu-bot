import { HlcClock, laterHlc, type Hlc } from "./hlc.ts";
import { localSide, type LocalDeps, type LocalEntity, type LocalSide } from "./local.ts";
import {
  BadSyncFile, contentHash, encode, KINDS, parseChunk, parseManifest, parseRecord, splitKey, TOMBSTONE,
  type ChatChunk, type EntityKey, type Kind, type Manifest, type SyncRecord,
} from "./records.ts";
import { keyFits, open, seal, sealKeycheck, type SyncKey } from "./seal.ts";
import { SyncFolder, type DevicePolicy, type EntityState, type SyncNotice, type SyncState } from "./state.ts";
import { FORMAT_FILE, KEYCHECK_FILE, layout, mapLimit, SYNC_FORMAT, type SyncFile, type SyncTransport } from "./transport.ts";

export class WrongSyncKey extends Error {}
export class SyncFormatTooNew extends Error {}

/** A version this device took that it cannot hold (a room none of whose bots are here): not a deletion of its own. */
const ABSENT = "absent";

const WORK_SENDS: ReadonlySet<Kind> = new Set(["bot", "soul", "skill", "library", "routine"]);

export function sends(policy: DevicePolicy, kind: Kind, bot: string | undefined): boolean {
  if (!policy.work || WORK_SENDS.has(kind)) return true;
  return (kind === "chat" || kind === "memory") && bot !== undefined && policy.chatsFromHere.includes(bot);
}

export type Decision = "skip" | "adopt" | "apply" | "keep-both" | "merge";

/**
 * What to do with another device's version of an entity. Newest stamp wins. A version no newer than the one this device
 * has, or already here, changes nothing, so a deleted entity never comes back from an older record. When an incoming
 * newer version never saw this device's own edit, both changed since they last agreed: the newer one takes the entity
 * and this device's edit stays as a copy. Only the device holding the older edit makes that copy, so every device ends
 * with the same pair.
 */
export function decide(record: SyncRecord, state: EntityState | undefined, localHash: string | null, me: string, merges: boolean): Decision {
  if (merges) return record.data === null ? "skip" : "merge";
  if (state && record.hlc <= state.hlc) return "skip";
  if (record.data === null ? localHash === null : localHash === record.hash) return "adopt";
  const unseen = !record.seen[me] || record.seen[me]! < (state?.hlc ?? "");
  return state?.mine && localHash !== null && unseen ? "keep-both" : "apply";
}

export interface SyncOptions extends LocalDeps {
  transport: SyncTransport;
  key: SyncKey;
  /** This device's name the first time it syncs; its host name otherwise. */
  deviceName?: string;
  /** This data folder's environment id, said in its manifest. */
  environmentId?: string;
  now?: () => number;
}

export interface SyncResult {
  /** Files this device wrote to the shared space. */
  wrote: number;
  /** Entities and conversations changed here. */
  applied: number;
  notices: SyncNotice[];
  /** Devices whose conversations a running turn holds: they come in on a later sync. */
  waiting: number;
}

interface Remote { device: string; name: string; environment?: string; newest: Hlc | null; records: SyncRecord[]; chunks: ChatChunk[] }

/** The clear format file and the sealed keycheck: written once, by the computer that made the key. */
export const rootFiles = (key: SyncKey): SyncFile[] => [{ path: FORMAT_FILE, bytes: encode(SYNC_FORMAT) }, { path: KEYCHECK_FILE, bytes: sealKeycheck(key, KEYCHECK_FILE) }];

async function openSpace(transport: SyncTransport, key: SyncKey): Promise<SyncFile[]> {
  const format = await transport.read(FORMAT_FILE);
  if (!format) return rootFiles(key);
  let version: unknown;
  try { version = (JSON.parse(Buffer.from(format).toString("utf8")) as { version?: unknown }).version; } catch { throw new BadSyncFile(`${FORMAT_FILE} is not JSON.`); }
  if (version !== SYNC_FORMAT.version) throw new SyncFormatTooNew(`The synced data is format ${String(version)}; this Edu Bot reads format ${SYNC_FORMAT.version}. Update Edu Bot.`);
  const check = await transport.read(KEYCHECK_FILE);
  if (!check || !keyFits(key, KEYCHECK_FILE, check)) throw new WrongSyncKey("This sync key does not open the synced data.");
  return [];
}

const READS_AT_ONCE = 8;

async function readRemotes(transport: SyncTransport, key: SyncKey, me: string, seen: SyncState["seen"]): Promise<{ remotes: Remote[]; listed: boolean }> {
  const paths = await transport.list();
  const devices = [...new Set(paths.flatMap((path) => { const device = layout.deviceOf(path); return device && device !== me ? [device] : []; }))].sort();
  const manifests = await mapLimit(devices, READS_AT_ONCE, async (device) => {
    const path = layout.manifest(device);
    const sealed = await transport.read(path);
    if (!sealed) return null;
    const manifest = parseManifest(open(key, path, sealed), path);
    if (manifest.device !== device) throw new BadSyncFile(`${path} names another device.`);
    return { path, manifest };
  });
  const remotes: Remote[] = [];
  const wanted: Array<{ remote: Remote; path: string }> = [];
  for (const { path, manifest } of manifests.filter((held) => held !== null)) {
    const device = manifest.device;
    const remote: Remote = { device, name: manifest.name, ...(manifest.environment ? { environment: manifest.environment } : {}), newest: null, records: [], chunks: [] };
    for (const entry of manifest.entries) {
      remote.newest = laterHlc(remote.newest, entry.hlc);
      if (seen[device] && entry.hlc <= seen[device]!) continue;
      if (!entry.path.startsWith(layout.folder(device))) throw new BadSyncFile(`${path} lists ${entry.path}, which is not in its folder.`);
      wanted.push({ remote, path: entry.path });
    }
    remotes.push(remote);
  }
  const files = await mapLimit(wanted, READS_AT_ONCE, async ({ path }) => transport.read(path));
  const listed = paths.includes(layout.manifest(me));
  wanted.forEach(({ remote, path }, at) => {
    const bytes = files[at];
    if (!bytes) throw new BadSyncFile(`${layout.manifest(remote.device)} lists ${path}, which is not in its folder.`);
    const plain = open(key, path, bytes);
    if (path.includes("/chats/")) {
      const chunk = parseChunk(plain, path);
      if (chunk.device !== remote.device || path !== layout.chunk(remote.device, chunk.threadId, chunk.seq)) throw new BadSyncFile(`${path} is not where its device put it.`);
      remote.chunks.push(chunk);
    } else {
      const record = parseRecord(plain, path);
      if (record.device !== remote.device || path !== layout.record(remote.device, record.key)) throw new BadSyncFile(`${path} is not where its device put it.`);
      remote.records.push(record);
    }
  });
  return { remotes, listed };
}

const botOf = (key: EntityKey): string | undefined => {
  const { kind, id } = splitKey(key);
  return kind === "memory" || kind === "skill" ? id.slice(0, id.indexOf("/")) : undefined;
};

interface RunContext { local: LocalSide; folder: SyncFolder; state: SyncState; me: string; name: string; policy: DevicePolicy; now: () => number }

class Run {
  readonly clock: HlcClock;
  readonly pending = new Map<EntityKey, SyncRecord>();
  readonly notices: SyncNotice[] = [];
  applied = 0;
  readonly local: LocalSide;
  readonly folder: SyncFolder;
  readonly state: SyncState;
  readonly me: string;
  readonly name: string;
  readonly policy: DevicePolicy;

  constructor({ local, folder, state, me, name, policy, now }: RunContext) {
    this.local = local; this.folder = folder; this.state = state; this.me = me; this.name = name; this.policy = policy;
    this.clock = new HlcClock(me, state.clock, now);
  }

  private entity(key: EntityKey): LocalEntity | null {
    const { kind, id } = splitKey(key);
    return this.local.kinds[kind].read(id);
  }

  collect(): void {
    const present = new Set<EntityKey>();
    for (const kind of KINDS) {
      for (const entity of this.local.kinds[kind].list()) {
        present.add(entity.key);
        const hash = contentHash(entity.data), held = this.state.entities[entity.key], send = sends(this.policy, kind, entity.bot);
        if (held?.hash !== hash || (send && held.mine && !this.sent(entity.key, held.hlc))) this.stamp(entity.key, entity.data, hash, entity.create, send);
      }
    }
    for (const [key, held] of Object.entries(this.state.entities) as Array<[EntityKey, EntityState]>) {
      if (present.has(key) || held.hash === TOMBSTONE || held.hash === ABSENT) continue;
      this.stamp(key, null, TOMBSTONE, undefined, sends(this.policy, splitKey(key).kind, botOf(key)));
    }
  }

  private sent(key: EntityKey, hlc: Hlc): boolean {
    return this.pending.has(key) || this.state.published[key]?.hlc === hlc || this.state.outbox.records.some((record) => record.key === key && record.hlc === hlc);
  }

  private stamp(key: EntityKey, data: unknown, hash: string, create: Record<string, string> | undefined, send: boolean): void {
    const hlc = this.clock.tick();
    this.state.entities[key] = { hash, hlc, mine: true };
    if (send) this.pending.set(key, { key, hlc, device: this.me, seen: { ...this.state.seen }, hash, data, ...(create ? { create } : {}) });
  }

  observe(remotes: readonly Remote[]): void {
    for (const remote of remotes) if (remote.newest) this.clock.observe(remote.newest);
  }

  records(remotes: readonly Remote[], kinds: readonly Kind[]): void {
    const records = remotes.flatMap((remote) => remote.records).sort((a, b) => a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0);
    for (const kind of kinds) for (const record of records) if (splitKey(record.key).kind === kind) this.take(record);
  }

  private take(record: SyncRecord): void {
    const { kind, id } = splitKey(record.key);
    const port = this.local.kinds[kind];
    const local = this.entity(record.key);
    const localHash = local ? contentHash(local.data) : null;
    const decision = decide(record, this.state.entities[record.key], localHash, this.me, port.merge !== undefined);
    if (decision === "skip") return;
    if (decision === "merge") {
      port.apply(id, port.merge!(local?.data, record.data), record.create);
      const after = this.entity(record.key);
      const afterHash = after ? contentHash(after.data) : null;
      if (afterHash !== null && afterHash !== localHash) this.applied++;
      const holdsPiecesOnlyHere = afterHash !== null && afterHash !== record.hash;
      if (!holdsPiecesOnlyHere) this.settle(record, after);
      return;
    }
    if (decision === "keep-both" && local && port.copy) {
      const copy = port.copy(local, this.name);
      const named = (local.data as { name?: unknown }).name;
      this.notices.push({ at: Date.now(), key: record.key, copy, name: typeof named === "string" ? named : id, device: this.name });
    }
    if (decision !== "adopt") {
      if (record.data === null) port.remove(id); else port.apply(id, record.data, record.create);
      this.applied++;
    }
    this.settle(record, this.entity(record.key));
  }

  private settle(record: SyncRecord, local: LocalEntity | null): void {
    this.state.entities[record.key] = { hash: local ? contentHash(local.data) : record.data === null ? TOMBSTONE : ABSENT, hlc: record.hlc, mine: false };
    this.pending.delete(record.key);
  }

  chats(remote: Remote): boolean {
    let clear = true;
    const known = new Map<string, Set<string>>();
    for (const chunk of [...remote.chunks].sort((a, b) => a.seq - b.seq)) {
      if (this.state.entities[`chat:${chunk.threadId}`]?.hash === TOMBSTONE) continue;
      const arrival = this.local.addChat(chunk);
      if (arrival === "waiting") { clear = false; continue; }
      if (arrival === "missing") continue;
      const ids = known.get(chunk.threadId) ?? this.folder.knownMessageIds(chunk.threadId);
      for (const row of chunk.rows) ids.add(row.id);
      known.set(chunk.threadId, ids);
      this.applied++;
    }
    for (const [threadId, ids] of known) this.folder.saveKnownMessageIds(threadId, ids);
    return clear;
  }

  outgoingChunks(): ChatChunk[] {
    const chunks: ChatChunk[] = [];
    for (const thread of this.local.threads()) {
      if (!sends(this.policy, "chat", thread.bot) || this.state.entities[`chat:${thread.threadId}`]?.hash === TOMBSTONE) continue;
      const known = this.folder.knownMessageIds(thread.threadId);
      const rows = thread.rows.filter((row) => !known.has(row.id));
      if (!rows.length) continue;
      for (const row of rows) known.add(row.id);
      this.folder.saveKnownMessageIds(thread.threadId, known);
      chunks.push({ threadId: thread.threadId, seq: ++this.state.seq, hlc: this.clock.tick(), device: this.me, owner: thread.owner, task: thread.task,
        rows: rows.map((row) => this.local.portableMessage(row)), leaf: thread.leaf });
    }
    return chunks;
  }
}

const RECORD_KINDS_BEFORE_CHATS = KINDS.filter((kind) => kind !== "chat");

/** One sync: read what the other devices wrote, merge it into this data folder, then write this device's changes. Run
 * again with nothing new, it changes nothing and writes nothing. */
export async function syncOnce(options: SyncOptions): Promise<SyncResult> {
  const local = localSide(options);
  const folder = new SyncFolder(local.dataDir);
  const device = folder.device(options.deviceName);
  const state = folder.state();
  const rootFiles = await openSpace(options.transport, options.key);
  const { remotes, listed } = await readRemotes(options.transport, options.key, device.id, state.seen);

  folder.savePeers(Object.fromEntries(remotes.map((remote) => [remote.device, remote.name])));
  folder.savePeerEnvironments(Object.fromEntries(remotes.flatMap((remote) => (remote.environment ? [[remote.device, remote.environment]] : []))));
  local.placeRoutines(device.id);
  const run = new Run({ local, folder, state, me: device.id, name: device.name, policy: folder.policy(), now: options.now ?? Date.now });
  run.collect();
  run.observe(remotes);
  run.records(remotes, RECORD_KINDS_BEFORE_CHATS);
  const held = new Set(remotes.filter((remote) => !run.chats(remote)).map((remote) => remote.device));
  run.records(remotes, ["chat"]);
  for (const remote of remotes) if (!held.has(remote.device) && remote.newest) state.seen[remote.device] = laterHlc(state.seen[remote.device], remote.newest)!;
  run.collect();

  const current = (record: SyncRecord) => !run.pending.has(record.key) && state.entities[record.key]?.mine === true && state.entities[record.key]?.hlc === record.hlc;
  const records = [...state.outbox.records.filter(current), ...run.pending.values()];
  const chunks = [...state.outbox.chunks, ...run.outgoingChunks()];
  state.outbox = { records, chunks };
  state.clock = run.clock.current;
  folder.saveState(state);
  folder.addNotices(run.notices);
  const announce = options.environmentId !== undefined && state.announced !== options.environmentId;
  if (listed && !records.length && !chunks.length && !rootFiles.length && !announce) return { wrote: 0, applied: run.applied, notices: run.notices, waiting: held.size };

  const files: SyncFile[] = [...rootFiles];
  const published = { ...state.published }, written = [...state.chunks];
  const put = (path: string, value: unknown) => files.push({ path, bytes: seal(options.key, path, encode(value)) });
  for (const record of records) {
    const path = layout.record(device.id, record.key);
    put(path, record);
    published[record.key] = { path, hlc: record.hlc };
  }
  for (const chunk of chunks) {
    const path = layout.chunk(device.id, chunk.threadId, chunk.seq);
    put(path, chunk);
    written.push({ path, hlc: chunk.hlc });
  }
  put(layout.manifest(device.id), { device: device.id, name: device.name, ...(options.environmentId ? { environment: options.environmentId } : {}), entries: [...Object.values(published), ...written] } satisfies Manifest);
  await options.transport.writeOwn(files);
  Object.assign(state, { published, chunks: written, outbox: { records: [], chunks: [] }, ...(options.environmentId ? { announced: options.environmentId } : {}) });
  folder.saveState(state);
  return { wrote: files.length, applied: run.applied, notices: run.notices, waiting: held.size };
}
