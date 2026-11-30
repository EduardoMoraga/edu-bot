import { randomBytes } from "node:crypto";
import { z } from "zod";

import { GOOGLE, googleClientId, googleClientSecret, googleError, googleTokens, loopbackSignIn, type GoogleClient, type GoogleHosts, type GoogleSession } from "./google-signin.ts";
import type { SyncProvider } from "./provider.ts";
import { FORMAT_FILE, KEYCHECK_FILE, layout, mapLimit, TransportRefused, type SyncFile, type SyncTransport } from "./transport.ts";

const FILES = "/drive/v3/files";
const UPLOAD = "/upload/drive/v3/files";
const LONGEST_WAIT_MS = 30_000;
const RATE_LIMIT_TRIES = 3;
const LIMITED_FOR_MS = 60_000;
const READS_AT_ONCE = 8;
const CACHED_FILES = 256;
const RATE_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);

interface Answer { status: number; bytes: Uint8Array; json(): unknown }

export interface DriveApi {
  call(method: string, path: string, init?: { query?: Record<string, string>; body?: Uint8Array; contentType?: string }): Promise<Answer>;
}

const reasonSchema = z.object({ error: z.object({ errors: z.array(z.object({ reason: z.string() })).optional() }) });

function rateLimitWait(status: number, body: unknown, retryAfter: string | null, tries: number): number | null {
  const reasons = reasonSchema.safeParse(body).data?.error.errors?.map((error) => error.reason) ?? [];
  if (status !== 429 && !(status === 403 && reasons.some((reason) => RATE_REASONS.has(reason)))) return null;
  const seconds = Number(retryAfter);
  if (retryAfter !== null && Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  return 1000 * 2 ** (tries - 1) + Math.floor(Math.random() * 250);
}

/** Drive v3 over fetch, as the person whose `session` it is. A 401 refreshes the access token once; Google's rate limits
 * are waited out inside the call when the wait is short, as for GitHub. */
export function driveApi(session: GoogleSession, options: { hosts?: GoogleHosts; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number } = {}): DriveApi {
  const { hosts = GOOGLE, fetch: send = fetch, now = Date.now } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  return {
    async call(method, path, init = {}) {
      let refreshed = false;
      for (let tries = 1; ; tries++) {
        const url = new URL(path, hosts.api);
        for (const [name, value] of Object.entries(init.query ?? {})) url.searchParams.set(name, value);
        const token = await session.accessToken();
        let response: Response;
        try {
          response = await send(url, {
            method, redirect: "error",
            headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(init.contentType ? { "content-type": init.contentType } : {}) },
            ...(init.body ? { body: init.body } : {}),
          });
        } catch {
          throw googleError("offline", "Google cannot be reached from this computer.");
        }
        const bytes = new Uint8Array(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
        const json = () => { try { return JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown; } catch { return null; } };
        if (response.status === 401) {
          if (refreshed) throw googleError("signed-out", "Google signed this computer out. Connect again.");
          refreshed = true;
          session.drop();
          tries--;
          continue;
        }
        const wait = rateLimitWait(response.status, json(), response.headers.get("retry-after"), tries);
        if (wait !== null) {
          if (wait > LONGEST_WAIT_MS || tries >= RATE_LIMIT_TRIES) throw googleError("rate-limited", "Google asked Edu Bot to wait before syncing again.", now() + Math.max(wait, LIMITED_FOR_MS));
          await sleep(wait);
          continue;
        }
        if (response.status >= 500) throw googleError("offline", "Google Drive is not answering right now.");
        return { status: response.status, bytes, json };
      }
    },
  };
}

function expectJson<T>(answer: Answer, ok: readonly number[], schema: z.ZodType<T>, what: string): T {
  if (!ok.includes(answer.status)) throw googleError("refused", `Google Drive refused to ${what} (${answer.status}).`);
  const parsed = schema.safeParse(answer.json());
  if (!parsed.success) throw googleError("refused", `Google Drive answered in an unexpected way when asked to ${what}.`);
  return parsed.data;
}

const driveFileSchema = z.object({ id: z.string().min(1), name: z.string(), createdTime: z.string() });
type DriveFile = z.infer<typeof driveFileSchema>;
const pageSchema = z.object({ nextPageToken: z.string().optional(), files: z.array(driveFileSchema) });
/** A computer's commit: each of its logical paths, by the Drive file that holds it. */
const headSchema = z.object({ files: z.record(z.string(), z.string().min(1)) });
type Head = z.infer<typeof headSchema>;

const HEAD_NAME = /^devices\/([\w-]{1,64})\/HEAD$/u;
const headName = (device: string) => `${layout.folder(device)}HEAD`;
const isRoot = (path: string) => path === FORMAT_FILE || path === KEYCHECK_FILE;

/** Of several files with one name, the one created first, then the lowest id: every computer picks the same one. */
const earliest = (files: readonly DriveFile[]): DriveFile | undefined =>
  [...files].sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];

interface Snapshot { files: DriveFile[]; roots: Map<string, string>; paths: Map<string, string>; ownHead: DriveFile | undefined; own: Head }

/**
 * The shared space as the Drive app folder (`appDataFolder`), which only Edu Bot sees. Drive has no commit across files,
 * so each computer keeps one HEAD file naming the Drive file of each of its paths: a write uploads new files, then
 * changes HEAD in one request, then deletes its files HEAD no longer names, so the others see all of a write or none.
 * Files are read only through HEAD and the root files; a root file two first computers made at once goes to the one
 * created first.
 */
export function driveTransport(api: DriveApi, device: string): SyncTransport {
  const own = layout.folder(device);
  const cache = new Map<string, Uint8Array>();
  let snapshot: Snapshot | null = null;
  let writing: Promise<void> = Promise.resolve();

  async function listAll(): Promise<DriveFile[]> {
    const files: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      const page = expectJson(await api.call("GET", FILES, { query: { spaces: "appDataFolder", fields: "nextPageToken,files(id,name,createdTime)", pageSize: "1000", ...(pageToken ? { pageToken } : {}) } }),
        [200], pageSchema, "list the synced files");
      files.push(...page.files);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return files;
  }

  async function media(id: string): Promise<Uint8Array> {
    const answer = await api.call("GET", `${FILES}/${encodeURIComponent(id)}`, { query: { alt: "media" } });
    if (answer.status === 404) throw googleError("offline", "Another computer synced while this one read its files; it tries again soon.");
    if (answer.status !== 200) throw googleError("refused", `Google Drive refused to read a synced file (${answer.status}).`);
    return answer.bytes;
  }

  async function cached(id: string): Promise<Uint8Array> {
    const held = cache.get(id);
    if (held) return held;
    const bytes = await media(id);
    cache.set(id, bytes);
    if (cache.size > CACHED_FILES) cache.delete(cache.keys().next().value!);
    return bytes;
  }

  async function readHead(file: DriveFile, owner: string): Promise<Head> {
    const bytes = await media(file.id);
    let parsed: unknown = null;
    try { parsed = JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { parsed = null; }
    const head = headSchema.safeParse(parsed);
    if (!head.success) throw new TransportRefused(`${file.name} is not a sync HEAD.`);
    const stray = Object.keys(head.data.files).find((path) => !path.startsWith(layout.folder(owner)));
    if (stray) throw new TransportRefused(`${file.name} names ${stray}, which is not in its folder.`);
    return head.data;
  }

  async function take(): Promise<Snapshot> {
    const files = await listAll();
    const named = (name: string) => files.filter((file) => file.name === name);
    const roots = new Map([FORMAT_FILE, KEYCHECK_FILE].flatMap((name) => { const file = earliest(named(name)); return file ? [[name, file.id] as const] : []; }));
    const devices = [...new Set(files.flatMap((file) => HEAD_NAME.exec(file.name)?.[1] ?? []))].sort();
    const heads = await mapLimit(devices, READS_AT_ONCE, async (owner) => {
      const file = earliest(named(headName(owner)))!;
      return { owner, file, head: await readHead(file, owner) };
    });
    const mine = heads.find((head) => head.owner === device);
    return {
      files, roots, ownHead: mine?.file, own: mine?.head ?? { files: {} },
      paths: new Map(heads.flatMap(({ head }) => Object.entries(head.files))),
    };
  }

  function multipart(name: string, bytes: Uint8Array): { body: Uint8Array; contentType: string } {
    const boundary = `edu-bot-${randomBytes(16).toString("hex")}`;
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: ["appDataFolder"] })}\r\n--${boundary}\r\ncontent-type: application/octet-stream\r\n\r\n`),
      Buffer.from(bytes),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return { body, contentType: `multipart/related; boundary=${boundary}` };
  }

  async function create(name: string, bytes: Uint8Array): Promise<string> {
    const { id } = expectJson(await api.call("POST", UPLOAD, { query: { uploadType: "multipart", fields: "id" }, ...multipart(name, bytes) }), [200], z.object({ id: z.string().min(1) }), "upload a synced file");
    cache.set(id, Uint8Array.from(bytes));
    return id;
  }

  async function remove(id: string): Promise<void> {
    const answer = await api.call("DELETE", `${FILES}/${encodeURIComponent(id)}`);
    if (answer.status !== 204 && answer.status !== 200 && answer.status !== 404) throw googleError("refused", `Google Drive refused to delete a synced file (${answer.status}).`);
    cache.delete(id);
  }

  /** Creates the root files still missing. Of two first computers, the one whose copy was created later deletes it and
   * is refused. */
  async function claimRoots(roots: readonly SyncFile[]): Promise<void> {
    const made = await mapLimit(roots, READS_AT_ONCE, async (file) => ({ path: file.path, id: await create(file.path, file.bytes) }));
    const after = await listAll();
    const lost = made.filter(({ path, id }) => earliest(after.filter((file) => file.name === path))?.id !== id);
    await mapLimit(lost, READS_AT_ONCE, ({ id }) => remove(id));
    if (lost.length) throw new TransportRefused(`${lost[0]!.path} is already in the shared space.`);
  }

  async function write(files: readonly SyncFile[]): Promise<void> {
    const roots = files.filter((file) => isRoot(file.path));
    const rest = files.filter((file) => !isRoot(file.path));
    const stray = rest.find((file) => !file.path.startsWith(own));
    if (stray) throw new TransportRefused(`${device} may not write ${stray.path}`);
    const before = await take();
    const taken = roots.find((file) => before.roots.has(file.path));
    if (taken) throw new TransportRefused(`${taken.path} is already in the shared space.`);
    const uploaded = await mapLimit(rest, READS_AT_ONCE, async (file) => [file.path, await create(file.path, file.bytes)] as const);
    if (roots.length) await claimRoots(roots);
    if (!rest.length) { snapshot = null; return; }
    const head: Head = { files: { ...before.own.files, ...Object.fromEntries(uploaded) } };
    const body = Buffer.from(JSON.stringify(head));
    if (before.ownHead) {
      const answer = await api.call("PATCH", `${UPLOAD}/${encodeURIComponent(before.ownHead.id)}`, { query: { uploadType: "media" }, body, contentType: "application/json" });
      expectJson(answer, [200], z.object({ id: z.string() }), "save the sync HEAD");
    } else {
      await create(headName(device), body);
    }
    snapshot = null;
    const named = new Set(Object.values(head.files));
    const ownHeadId = before.ownHead?.id;
    const unnamed = before.files.filter((file) => file.name.startsWith(own) && file.id !== ownHeadId && !named.has(file.id));
    await mapLimit(unnamed, READS_AT_ONCE, (file) => remove(file.id).catch(() => {}));
  }

  return {
    async list() {
      snapshot = await take();
      return [...snapshot.roots.keys(), ...snapshot.paths.keys()].sort();
    },
    async read(path) {
      snapshot ??= await take();
      const id = isRoot(path) ? snapshot.roots.get(path) : snapshot.paths.get(path);
      return id ? cached(id) : null;
    },
    writeOwn(files) {
      const next = writing.then(() => write(files));
      writing = next.catch(() => {});
      return next;
    },
  };
}

export interface GoogleProviderOptions {
  clientId?: string;
  clientSecret?: string;
  hosts?: GoogleHosts;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signInMs?: number;
}

/** Google as the place sync lives: the Drive app folder, signed in in the system browser. Needs both the client id and
 * its secret; without them it has no sign-in. */
export function googleProvider(options: GoogleProviderOptions = {}): SyncProvider {
  const id = options.clientId ?? googleClientId();
  const secret = options.clientSecret ?? googleClientSecret();
  const now = options.now ?? Date.now;
  const client: GoogleClient | null = id && secret ? { id, secret, hosts: options.hosts ?? GOOGLE, fetch: options.fetch ?? fetch, now } : null;
  const tokens = client ? googleTokens(client) : null;
  return {
    id: "google",
    signIn: client && tokens ? loopbackSignIn(client, { tokens, timeoutMs: options.signInMs }) : null,
    async open(refreshToken, device) {
      if (!client || !tokens) throw googleError("refused", "Sign-in with Google is not set up in this Edu Bot.");
      const session = tokens.for(refreshToken);
      const account = await session.account();
      return { account, transport: driveTransport(driveApi(session, { hosts: client.hosts, fetch: client.fetch, sleep: options.sleep, now }), device) };
    },
  };
}
