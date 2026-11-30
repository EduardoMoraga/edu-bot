import { createHash } from "node:crypto";
import { z } from "zod";

import { canonicalJson } from "../../shared/package-format.ts";
import type { Message } from "../store.ts";
import { parseHlc, type Hlc } from "./hlc.ts";

/** Applied in this order, so what an entity refers to (a bot, a library skill, a room) is there before it. */
export const KINDS = ["library", "bot", "soul", "skill", "room", "routine", "memory", "chat"] as const;
export type Kind = typeof KINDS[number];

/** `<kind>:<id>`: `bot:<botId>`, `soul:<botId>`, `skill:<botId>/<name>`, `library:<name>`, `room:<roomId>`,
 * `routine:<routineId>`, `memory:<botId>/<path>`, `chat:<threadId>`. */
export type EntityKey = `${Kind}:${string}`;

export const entityKey = (kind: Kind, id: string): EntityKey => `${kind}:${id}`;
export function splitKey(key: EntityKey): { kind: Kind; id: string } {
  const at = key.indexOf(":");
  return { kind: key.slice(0, at) as Kind, id: key.slice(at + 1) };
}

export const TOMBSTONE = "deleted";
export const contentHash = (data: unknown): string => createHash("sha256").update(canonicalJson(data)).digest("hex").slice(0, 32);

/** One entity's version as a device wrote it. `data` null is a tombstone. */
export interface SyncRecord {
  key: EntityKey;
  hlc: Hlc;
  device: string;
  /** The newest stamp the writing device had seen from each other device when this version was made. */
  seen: Record<string, Hlc>;
  hash: string;
  data: unknown;
  /** What only making the entity needs, such as the first conversation's id: not part of the version. */
  create?: Record<string, string>;
}

export type ChatOwner = { kind: "bot" | "group"; id: string };

/** Messages of one conversation that a device sent for the first time, in one append-only file. */
export interface ChatChunk {
  threadId: string;
  seq: number;
  hlc: Hlc;
  device: string;
  owner: ChatOwner;
  /** The conversation's entry in its owner's list, for a device that does not have it yet. */
  task: Record<string, unknown>;
  rows: Message[];
  leaf: string | null;
}

export interface ManifestEntry { path: string; hlc: Hlc }
/** `environment`: the device's Edu Bot environment id, the one its descriptor says, so the person's app knows a saved
 * server is one of these computers. */
export interface Manifest { device: string; name: string; environment?: string; entries: ManifestEntry[] }

const hlc = z.string().refine((value) => parseHlc(value) !== null).transform((value) => value as Hlc);
const device = z.string().regex(/^[\w-]{1,64}$/);
const key = z.string().regex(/^(?:library|bot|soul|skill|room|routine|memory|chat):.{1,600}$/s).transform((value) => value as EntityKey);

const recordSchema = z.object({
  key, hlc, device,
  seen: z.record(z.string(), hlc),
  hash: z.string().min(1).max(64),
  data: z.unknown(),
  create: z.record(z.string(), z.string()).optional(),
});
const chunkSchema = z.object({
  threadId: z.string().min(1).max(200), seq: z.number().int().nonnegative(), hlc, device,
  owner: z.object({ kind: z.enum(["bot", "group"]), id: z.string().min(1).max(200) }),
  task: z.record(z.string(), z.unknown()),
  rows: z.array(z.object({ id: z.string().min(1), at: z.number() }).passthrough()).max(50_000),
  leaf: z.string().nullable(),
});
const manifestSchema = z.object({ device, name: z.string().max(200), environment: z.string().regex(/^[\w-]{1,64}$/).optional(), entries: z.array(z.object({ path: z.string().max(400), hlc })) });

export class BadSyncFile extends Error {}

function parse<T>(schema: z.ZodType<T>, bytes: Uint8Array, path: string): T {
  let value: unknown;
  try { value = JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { throw new BadSyncFile(`${path} is not JSON.`); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadSyncFile(`${path} is not a sync file this version reads.`);
  return parsed.data;
}

export const parseRecord = (bytes: Uint8Array, path: string): SyncRecord => parse(recordSchema, bytes, path) as SyncRecord;
export const parseChunk = (bytes: Uint8Array, path: string): ChatChunk => parse(chunkSchema, bytes, path) as unknown as ChatChunk;
export const parseManifest = (bytes: Uint8Array, path: string): Manifest => parse(manifestSchema, bytes, path);
export const encode = (value: unknown): Uint8Array => Buffer.from(JSON.stringify(value), "utf8");
