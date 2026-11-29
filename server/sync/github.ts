import { z } from "zod";

import { FORMAT_FILE, KEYCHECK_FILE, layout, mapLimit, TransportRefused, type SyncFile, type SyncTransport } from "./transport.ts";

export interface GitHubHosts { api: string; web: string }
export const GITHUB: GitHubHosts = { api: "https://api.github.com", web: "https://github.com" };
export const SYNC_REPO = "edu-bot-sync";

export type GitHubTrouble = "signed-out" | "offline" | "rate-limited" | "refused" | "public-repo";

/** Every failure talking to GitHub. Messages are one plain line and never hold the token. */
export class GitHubError extends Error {
  readonly trouble: GitHubTrouble;
  readonly retryAt: number | undefined;
  constructor(trouble: GitHubTrouble, message: string, retryAt?: number) {
    super(message);
    this.trouble = trouble;
    this.retryAt = retryAt;
  }
}

export interface GitHubOptions {
  token: string;
  hosts?: GitHubHosts;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface GitHubApi {
  call(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
  sleep(ms: number): Promise<void>;
}

const LONGEST_WAIT_MS = 30_000;
const RATE_LIMIT_TRIES = 3;
export const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function rateLimitWait(response: Response, now: number): number | null {
  if (response.status !== 403 && response.status !== 429) return null;
  const retryAfter = Number(response.headers.get("retry-after"));
  if (response.headers.has("retry-after") && Number.isFinite(retryAfter)) return Math.max(0, retryAfter * 1000);
  if (response.headers.get("x-ratelimit-remaining") !== "0") return response.status === 429 ? 60_000 : null;
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  return Number.isFinite(reset) ? Math.max(0, reset * 1000 - now) : 60_000;
}

export function gitHubApi({ token, hosts = GITHUB, fetch: send = fetch, sleep = sleepFor, now = Date.now }: GitHubOptions): GitHubApi {
  return {
    sleep,
    async call(method, path, body) {
      for (let tries = 1; ; tries++) {
        let response: Response;
        try {
          response = await send(`${hosts.api}${path}`, {
            method,
            headers: {
              accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28", "user-agent": "Edu-Bot",
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
        } catch {
          throw new GitHubError("offline", "GitHub cannot be reached from this computer.");
        }
        if (response.status === 401) throw new GitHubError("signed-out", "GitHub signed this computer out. Connect again.");
        const wait = rateLimitWait(response, now());
        if (wait !== null) {
          if (wait > LONGEST_WAIT_MS || tries >= RATE_LIMIT_TRIES) throw new GitHubError("rate-limited", "GitHub asked Edu Bot to wait before syncing again.", now() + wait);
          await sleep(wait);
          continue;
        }
        if (response.status >= 500) throw new GitHubError("offline", "GitHub is not answering right now.");
        const text = await response.text();
        let parsed: unknown = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
        return { status: response.status, body: parsed };
      }
    },
  };
}

function expectBody<T>(answer: { status: number; body: unknown }, ok: readonly number[], schema: z.ZodType<T>, what: string): T {
  if (!ok.includes(answer.status)) throw new GitHubError("refused", `GitHub refused to ${what} (${answer.status}).`);
  const parsed = schema.safeParse(answer.body);
  if (!parsed.success) throw new GitHubError("refused", `GitHub answered in an unexpected way when asked to ${what}.`);
  return parsed.data;
}

const userSchema = z.object({ login: z.string().min(1), id: z.number().int() });
const repoSchema = z.object({ name: z.string(), private: z.boolean(), default_branch: z.string().min(1), owner: z.object({ login: z.string() }) });
const refSchema = z.object({ object: z.object({ sha: z.string() }) });
const commitSchema = z.object({ sha: z.string(), tree: z.object({ sha: z.string() }) });
const treeSchema = z.object({ sha: z.string(), truncated: z.boolean().optional(), tree: z.array(z.object({ path: z.string(), type: z.string(), sha: z.string() })) });
const blobSchema = z.object({ content: z.string(), encoding: z.literal("base64") });
const shaSchema = z.object({ sha: z.string() });

export interface GitHubUser { login: string; id: number }

export async function gitHubUser(api: GitHubApi): Promise<GitHubUser> {
  return expectBody(await api.call("GET", "/user"), [200], userSchema, "say who this token belongs to");
}

export interface SyncRepo { owner: string; name: string; branch: string }

/** The account's private `edu-bot-sync` repo, made on first use. A public repo of that name is refused, never used. */
export async function openSyncRepo(api: GitHubApi, login: string): Promise<SyncRepo> {
  const found = await api.call("GET", `/repos/${encodeURIComponent(login)}/${SYNC_REPO}`);
  const repo = found.status === 404
    ? expectBody(await api.call("POST", "/user/repos", { name: SYNC_REPO, private: true, auto_init: true, description: "Edu Bot account sync. Every file is encrypted on your computers." }), [201], repoSchema,
      `create the private repo ${SYNC_REPO}; give the token access to a private repo named ${SYNC_REPO}`)
    : expectBody(found, [200], repoSchema, `open the repo ${SYNC_REPO}`);
  if (!repo.private) throw new GitHubError("public-repo", `The GitHub repo ${SYNC_REPO} is public. Make it private on GitHub, then connect again.`);
  return { owner: repo.owner.login, name: repo.name, branch: repo.default_branch };
}

interface Head { commit: string | null; tree: string | null; files: Map<string, string> }

const BLOB_BATCH = 8;
const PUSH_TRIES = 5;
const CACHED_BLOBS = 256;

/** The shared space as one branch of the sync repo: every `writeOwn` is one commit, moved onto the branch without force.
 * When another computer moved the branch first, the commit is rebuilt on the new head and tried again. */
export function gitHubTransport(api: GitHubApi, repo: SyncRepo, device: string): SyncTransport {
  const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/git`;
  const branch = encodeURIComponent(repo.branch);
  const blobs = new Map<string, Uint8Array>();
  let head: Head | null = null;

  const remember = (sha: string, bytes: Uint8Array) => {
    blobs.set(sha, bytes);
    if (blobs.size > CACHED_BLOBS) blobs.delete(blobs.keys().next().value!);
  };

  async function readHead(): Promise<Head> {
    const ref = await api.call("GET", `${base}/ref/heads/${branch}`);
    if (ref.status === 404 || ref.status === 409) return { commit: null, tree: null, files: new Map() };
    const commit = expectBody(ref, [200], refSchema, "read the sync branch").object.sha;
    const tree = expectBody(await api.call("GET", `${base}/commits/${commit}`), [200], commitSchema, "read the newest sync commit").tree.sha;
    const listing = expectBody(await api.call("GET", `${base}/trees/${tree}?recursive=1`), [200], treeSchema, "list the synced files");
    if (listing.truncated) throw new GitHubError("refused", "The sync repo holds more files than GitHub lists at once.");
    return { commit, tree, files: new Map(listing.tree.filter((entry) => entry.type === "blob").map((entry) => [entry.path, entry.sha])) };
  }

  async function blob(sha: string): Promise<Uint8Array> {
    const held = blobs.get(sha);
    if (held) return held;
    const answer = expectBody(await api.call("GET", `${base}/blobs/${sha}`), [200], blobSchema, "read a synced file");
    const bytes = Uint8Array.from(Buffer.from(answer.content, "base64"));
    remember(sha, bytes);
    return bytes;
  }

  async function commitOnto(at: Head, entries: Array<{ path: string; sha: string }>): Promise<{ commit: string; tree: string } | null> {
    const tree = expectBody(await api.call("POST", `${base}/trees`, {
      ...(at.tree ? { base_tree: at.tree } : {}),
      tree: entries.map((entry) => ({ path: entry.path, mode: "100644", type: "blob", sha: entry.sha })),
    }), [201], shaSchema, "save the synced files").sha;
    const commit = expectBody(await api.call("POST", `${base}/commits`, { message: `Sync from ${device}`, tree, parents: at.commit ? [at.commit] : [] }), [201], shaSchema, "save the sync commit").sha;
    const moved = at.commit
      ? await api.call("PATCH", `${base}/refs/heads/${branch}`, { sha: commit, force: false })
      : await api.call("POST", `${base}/refs`, { ref: `refs/heads/${repo.branch}`, sha: commit });
    if (moved.status === 422 || moved.status === 409) return null;
    expectBody(moved, [200, 201], refSchema, "move the sync branch");
    return { commit, tree };
  }

  return {
    async list() {
      head = await readHead();
      return [...head.files.keys()].sort();
    },
    async read(path) {
      head ??= await readHead();
      const sha = head.files.get(path);
      return sha ? blob(sha) : null;
    },
    async writeOwn(files: readonly SyncFile[]) {
      const own = layout.folder(device);
      const roots = files.filter((file) => file.path === FORMAT_FILE || file.path === KEYCHECK_FILE);
      for (const file of files) if (!roots.includes(file) && !file.path.startsWith(own)) throw new TransportRefused(`${device} may not write ${file.path}`);
      const entries = await mapLimit(files, BLOB_BATCH, async (file) => {
        const { sha } = expectBody(await api.call("POST", `${base}/blobs`, { content: Buffer.from(file.bytes).toString("base64"), encoding: "base64" }), [201], shaSchema, "upload a synced file");
        remember(sha, Uint8Array.from(file.bytes));
        return { path: file.path, sha };
      });
      for (let tries = 1; tries <= PUSH_TRIES; tries++) {
        const at = await readHead();
        const taken = roots.find((file) => at.files.has(file.path));
        if (taken) throw new TransportRefused(`${taken.path} is already in the sync repo.`);
        const landed = await commitOnto(at, entries);
        if (landed) {
          for (const entry of entries) at.files.set(entry.path, entry.sha);
          head = { ...landed, files: at.files };
          return;
        }
        await api.sleep(100 * tries + Math.floor(Math.random() * 400));
      }
      throw new GitHubError("offline", "Other computers kept syncing at the same moment; this one tries again soon.");
    },
  };
}
