import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomicIfChanged } from "../atomic.ts";
import { parseHlc, type Hlc } from "./hlc.ts";
import type { ChatChunk, EntityKey, ManifestEntry, SyncRecord } from "./records.ts";

export const ACCOUNT_SYNC_DIR = "account-sync";

export interface SyncDevice { id: string; name: string }

/** `work`: a work computer receives everything and sends only bot definitions, SOUL.md, skills and routines, plus the
 * chats and memory of the bots in `chatsFromHere`. */
export interface DevicePolicy { work: boolean; chatsFromHere: string[] }

/** The version this device last sent or applied, so a change since is this device's own edit. */
export interface EntityState { hash: string; hlc: Hlc; mine: boolean }

export interface SyncState {
  clock: Hlc | null;
  /** The newest stamp read from each other device. */
  seen: Record<string, Hlc>;
  entities: Record<EntityKey, EntityState>;
  /** This device's files in the shared space, as its manifest lists them: the newest record of each entity, and every chat chunk. */
  published: Record<string, ManifestEntry>;
  chunks: ManifestEntry[];
  seq: number;
  /** Made but not written yet: sent with the next write that succeeds. */
  outbox: { records: SyncRecord[]; chunks: ChatChunk[] };
  /** The environment id this device's manifest last said. */
  announced?: string;
}

export interface SyncNotice { at: number; key: EntityKey; copy: EntityKey; name: string; device: string }

const policySchema = z.object({ work: z.boolean(), chatsFromHere: z.array(z.string()) });
const deviceSchema = z.object({ id: z.string().regex(/^[\w-]{1,64}$/), name: z.string().min(1).max(200) });
const hlcValue = z.string().refine((value) => parseHlc(value) !== null).transform((value) => value as Hlc);
const stateSchema = z.object({
  clock: hlcValue.nullable(),
  seen: z.record(z.string(), hlcValue),
  entities: z.record(z.string(), z.object({ hash: z.string(), hlc: hlcValue, mine: z.boolean() })),
  published: z.record(z.string(), z.object({ path: z.string(), hlc: hlcValue })),
  chunks: z.array(z.object({ path: z.string(), hlc: hlcValue })),
  seq: z.number().int().nonnegative(),
  outbox: z.object({ records: z.array(z.unknown()), chunks: z.array(z.unknown()) }),
  announced: z.string().optional(),
});

const emptyState = (): SyncState => ({ clock: null, seen: {}, entities: {}, published: {}, chunks: [], seq: 0, outbox: { records: [], chunks: [] } });

function readJson<T>(file: string, schema: z.ZodType<T>): T | null {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return null; }
  const parsed = schema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${file} is not readable sync state.`);
  return parsed.data;
}

export class SyncFolder {
  readonly root: string;
  constructor(dataDir: string) {
    this.root = join(dataDir, ACCOUNT_SYNC_DIR);
  }

  private write(name: string, value: unknown): void {
    mkdirSync(join(this.root, name, ".."), { recursive: true, mode: 0o700 });
    writeFileAtomicIfChanged(join(this.root, name), `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600 });
  }

  heldDevice(): SyncDevice | null {
    return readJson(join(this.root, "device.json"), deviceSchema);
  }

  device(name?: string): SyncDevice {
    const held = this.heldDevice();
    if (held) return held;
    const made = { id: randomUUID(), name: name?.trim() || process.env.OMB_ENVIRONMENT_LABEL?.trim() || hostname().replace(/\.local$/iu, "") || "Edu Bot" };
    this.write("device.json", made);
    return made;
  }

  policy(): DevicePolicy {
    return readJson(join(this.root, "policy.json"), policySchema) ?? { work: false, chatsFromHere: [] };
  }

  setPolicy(policy: DevicePolicy): void {
    this.write("policy.json", { work: policy.work, chatsFromHere: [...new Set(policy.chatsFromHere)].sort() });
  }

  state(): SyncState {
    return (readJson(join(this.root, "state.json"), stateSchema) as SyncState | null) ?? emptyState();
  }

  saveState(state: SyncState): void {
    this.write("state.json", state);
  }

  knownMessageIds(threadId: string): Set<string> {
    return new Set(readJson(join(this.root, "known", `${encodeURIComponent(threadId)}.json`), z.array(z.string())) ?? []);
  }

  saveKnownMessageIds(threadId: string, ids: ReadonlySet<string>): void {
    this.write(join("known", `${encodeURIComponent(threadId)}.json`), [...ids].sort());
  }

  notices(): SyncNotice[] {
    return (readJson(join(this.root, "notices.json"), z.array(z.unknown())) ?? []) as SyncNotice[];
  }

  addNotices(added: readonly SyncNotice[]): void {
    if (added.length) this.write("notices.json", [...this.notices(), ...added].slice(-200));
  }

  dismissNotice(copy: EntityKey): boolean {
    const held = this.notices();
    const kept = held.filter((notice) => notice.copy !== copy);
    if (kept.length !== held.length) this.write("notices.json", kept);
    return kept.length !== held.length;
  }

  /** The other devices by id, with the name each gave itself in its last manifest. */
  peers(): Record<string, string> {
    return readJson(join(this.root, "peers.json"), z.record(z.string(), z.string())) ?? {};
  }

  savePeers(peers: Record<string, string>): void {
    this.write("peers.json", peers);
  }

  /** Sets of same-named bots the person chose to keep apart, each as `duplicateKey` says it. */
  keptApart(): Set<string> {
    return new Set(readJson(join(this.root, "kept-apart.json"), z.array(z.string())) ?? []);
  }

  keepApart(key: string): void {
    this.write("kept-apart.json", [...new Set([...this.keptApart(), key])].slice(-200));
  }

  /** The other devices' environment ids by device id, for those whose manifest says one. */
  peerEnvironments(): Record<string, string> {
    return readJson(join(this.root, "peer-environments.json"), z.record(z.string(), z.string())) ?? {};
  }

  savePeerEnvironments(environments: Record<string, string>): void {
    this.write("peer-environments.json", environments);
  }

  /** Forgets what this device synced and with whom, as if it had never synced; its id, its policy and the notices stay. */
  forgetSynced(): void {
    for (const name of ["state.json", "peers.json", "peer-environments.json", "known"]) rmSync(join(this.root, name), { recursive: true, force: true });
  }
}

/** This data folder's sync device id, or null before it first synced. */
export function syncDeviceId(dataDir: string): string | null {
  try { return readJson(join(dataDir, ACCOUNT_SYNC_DIR, "device.json"), deviceSchema)?.id ?? null; } catch { return null; }
}
