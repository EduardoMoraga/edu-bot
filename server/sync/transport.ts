import { createHash } from "node:crypto";

export interface SyncFile { path: string; bytes: Uint8Array }

/** Where devices meet. Every device reads every file; a device writes only `devices/<its id>/`, plus the root files
 * `format.json` and `keycheck` while they do not exist yet. */
export interface SyncTransport {
  list(): Promise<string[]>;
  read(path: string): Promise<Uint8Array | null>;
  /** All the files land or none do. */
  writeOwn(files: readonly SyncFile[]): Promise<void>;
}

export const FORMAT_FILE = "format.json";
export const KEYCHECK_FILE = "keycheck";
export const SYNC_FORMAT = { app: "edu-bot", kind: "account-sync", version: 1 } as const;

const name = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);

export const layout = {
  folder: (device: string) => `devices/${device}/`,
  manifest: (device: string) => `devices/${device}/manifest`,
  record: (device: string, key: string) => `devices/${device}/records/${name(key)}`,
  chunk: (device: string, threadId: string, seq: number) => `devices/${device}/chats/${name(threadId)}/${seq}`,
  deviceOf(path: string): string | null {
    return /^devices\/([\w-]{1,64})\//.exec(path)?.[1] ?? null;
  },
};

export class TransportRefused extends Error {}

/** `run` on every item, at most `limit` at once, with the results in the items' order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => { while (next < items.length) { const at = next++; results[at] = await run(items[at]!); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export class MemorySpace {
  readonly files = new Map<string, Uint8Array>();

  transport(device: string): SyncTransport {
    const own = layout.folder(device);
    return {
      list: async () => [...this.files.keys()].sort(),
      read: async (path) => this.files.get(path) ?? null,
      writeOwn: async (files) => {
        for (const file of files) {
          const root = (file.path === FORMAT_FILE || file.path === KEYCHECK_FILE) && !this.files.has(file.path);
          if (!root && !file.path.startsWith(own)) throw new TransportRefused(`${device} may not write ${file.path}`);
        }
        for (const file of files) this.files.set(file.path, Uint8Array.from(file.bytes));
      },
    };
  }
}
