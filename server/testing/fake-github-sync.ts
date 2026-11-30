// GitHub as account sync uses it, served from memory on 127.0.0.1: the device sign-in, the user, the private repo and
// the git-data endpoints (refs, commits, trees, blobs) over an in-memory object store. A branch moves only by fast-forward.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { GitHubHosts } from "../sync/github.ts";

interface Token { login: string; repos: "all" | string[]; canCreate: boolean; revoked?: boolean; expiresAt?: number }
interface Repo { owner: string; name: string; private: boolean; branch: string; head: string | null }
interface Code { device: string; user: string; interval: number; slowDowns: number; approved: string | null; lastPoll: number | null }
interface Limit { times: number; status: 403 | 429; retryAfter?: number; resetIn?: number }

const sha1 = (text: string | Buffer) => createHash("sha1").update(text).digest("hex");

export interface FakeGitHubSync {
  hosts: GitHubHosts;
  /** Every request as `METHOD /path`, in order. */
  requests: string[];
  /** The most API requests answered at once since the last call. */
  peakInFlight(): number;
  addUser(login: string): void;
  /** A token typed or pasted by the person. `repos`: the repos it may open; `canCreate`: it may make a new one. */
  addToken(login: string, options?: { repos?: "all" | string[]; canCreate?: boolean }): string;
  revoke(token: string): void;
  /** Every token handed out, by device sign-in or `addToken`. */
  tokensIssued(): string[];
  /** The person types `userCode` on github.com and signs in as `login`. */
  approve(userCode: string, login: string): void;
  /** Device sign-ins from now on give tokens that expire after `ms`, with a refresh token GitHub replaces on every use. */
  expireTokens(ms: number): void;
  /** This token stops working now, as if its time ran out. */
  expireNow(token: string): void;
  /** How many times a refresh token was used, accepted or not. */
  renewals(): number;
  /** The next device sign-in answers `slow_down` this many times before anything else. */
  slowDownNext(times: number): void;
  /** The next `times` API requests are refused as over GitHub's rate limit. */
  rateLimit(limit: Limit): void;
  /** The next `count` branch moves wait until all of them have arrived, so they race. */
  holdBranchMoves(count: number): void;
  makeRepo(owner: string, name: string, options?: { private?: boolean }): void;
  /** The files at the head of a repo's branch. */
  files(owner: string, name: string): Map<string, Buffer>;
  /** Every blob ever stored, current or not. */
  blobs(): Buffer[];
  commits(owner: string, name: string): number;
  close(): Promise<void>;
}

export async function startFakeGitHubSync(options: { now?: () => number } = {}): Promise<FakeGitHubSync> {
  const now = options.now ?? Date.now;
  const tokens = new Map<string, Token>();
  const users = new Map<string, number>();
  const repos = new Map<string, Repo>();
  const blobStore = new Map<string, Buffer>();
  const trees = new Map<string, Map<string, string>>();
  const commitStore = new Map<string, { tree: string; parents: string[] }>();
  const codes = new Map<string, Code>();
  const requests: string[] = [];
  let slowDowns = 0;
  let expiring: number | null = null;
  let renewals = 0;
  const refreshTokens = new Map<string, string>();
  let limit: Limit | null = null;
  let hold: { count: number; waiting: Array<() => void> } | null = null;
  let inFlight = 0, peak = 0;

  const putTree = (files: Map<string, string>) => {
    const sha = sha1(`tree ${JSON.stringify([...files].sort())}`);
    trees.set(sha, new Map(files));
    return sha;
  };
  const putCommit = (tree: string, parents: string[], message: string) => {
    const sha = sha1(`commit ${tree} ${parents.join(",")} ${message} ${randomBytes(4).toString("hex")}`);
    commitStore.set(sha, { tree, parents });
    return sha;
  };
  const putBlob = (bytes: Buffer) => {
    const sha = sha1(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]));
    blobStore.set(sha, bytes);
    return sha;
  };
  const descends = (commit: string, from: string): boolean => {
    const queue = [commit];
    for (let sha = queue.shift(); sha; sha = queue.shift()) {
      if (sha === from) return true;
      queue.push(...commitStore.get(sha)?.parents ?? []);
    }
    return false;
  };
  const makeRepo = (owner: string, name: string, init: boolean, isPrivate = true) => {
    const repo: Repo = { owner, name, private: isPrivate, branch: "main", head: null };
    if (init) repo.head = putCommit(putTree(new Map([["README.md", putBlob(Buffer.from(`# ${name}\n`))]])), [], "Initial commit");
    repos.set(`${owner}/${name}`, repo);
    return repo;
  };
  const repoView = (repo: Repo) => ({ name: repo.name, full_name: `${repo.owner}/${repo.name}`, private: repo.private, default_branch: repo.branch, owner: { login: repo.owner } });

  async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? JSON.parse(text) as Record<string, unknown> : {};
  }

  function issue(login: string, lifetime: number | null): Record<string, unknown> {
    const token = `gho_${randomBytes(18).toString("hex")}`;
    tokens.set(token, { login, repos: "all", canCreate: true, ...(lifetime === null ? {} : { expiresAt: now() + lifetime }) });
    if (lifetime === null) return { access_token: token, token_type: "bearer", scope: "repo" };
    const refresh = `ghr_${randomBytes(18).toString("hex")}`;
    refreshTokens.set(refresh, token);
    return { access_token: token, expires_in: lifetime / 1000, refresh_token: refresh, refresh_token_expires_in: 15_897_600, token_type: "bearer", scope: "repo" };
  }

  function deviceFlow(path: string, input: Record<string, unknown>, send: (status: number, value: unknown) => void): boolean {
    if (path === "/login/device/code") {
      const code: Code = { device: randomBytes(16).toString("hex"), user: `${randomBytes(2).toString("hex").toUpperCase()}-${randomBytes(2).toString("hex").toUpperCase()}`, interval: 5, slowDowns, approved: null, lastPoll: null };
      slowDowns = 0;
      codes.set(code.device, code);
      send(200, { device_code: code.device, user_code: code.user, verification_uri: `${hosts.web}/login/device`, expires_in: 900, interval: code.interval });
      return true;
    }
    if (path === "/login/oauth/access_token" && input.grant_type === "refresh_token") {
      renewals++;
      const access = refreshTokens.get(String(input.refresh_token));
      const held = access === undefined ? undefined : tokens.get(access);
      if (!held || expiring === null) { send(200, { error: "bad_refresh_token" }); return true; }
      refreshTokens.delete(String(input.refresh_token));
      held.revoked = true;
      send(200, issue(held.login, expiring));
      return true;
    }
    if (path === "/login/oauth/access_token") {
      const code = codes.get(String(input.device_code));
      if (!code || input.grant_type !== "urn:ietf:params:oauth:grant-type:device_code") { send(200, { error: "expired_token" }); return true; }
      const early = code.lastPoll !== null && now() - code.lastPoll < code.interval * 1000;
      code.lastPoll = now();
      if (code.slowDowns > 0 || early) {
        code.slowDowns = Math.max(0, code.slowDowns - 1);
        code.interval += 5;
        send(200, { error: "slow_down", interval: code.interval });
        return true;
      }
      if (!code.approved) { send(200, { error: "authorization_pending" }); return true; }
      codes.delete(code.device);
      send(200, issue(code.approved, expiring));
      return true;
    }
    return false;
  }

  async function api(method: string, path: string, req: IncomingMessage, send: (status: number, value: unknown) => void, res: ServerResponse) {
    if (limit && limit.times > 0) {
      limit.times--;
      if (limit.retryAfter !== undefined) res.setHeader("retry-after", String(limit.retryAfter));
      else { res.setHeader("x-ratelimit-remaining", "0"); res.setHeader("x-ratelimit-reset", String(Math.ceil((now() + (limit.resetIn ?? 1) * 1000) / 1000))); }
      return send(limit.status, { message: "API rate limit exceeded" });
    }
    const token = tokens.get(String(req.headers.authorization ?? "").replace(/^Bearer /u, ""));
    if (!token || token.revoked || (token.expiresAt !== undefined && now() >= token.expiresAt)) return send(401, { message: "Bad credentials" });
    const input = method === "GET" ? {} : await body(req);
    if (method === "GET" && path === "/user") return send(200, { login: token.login, id: users.get(token.login) });
    if (method === "POST" && path === "/user/repos") {
      if (!token.canCreate) return send(403, { message: "Resource not accessible by personal access token" });
      if (repos.has(`${token.login}/${String(input.name)}`)) return send(422, { message: "name already exists on this account" });
      return send(201, repoView(makeRepo(token.login, String(input.name), input.auto_init === true, input.private === true)));
    }
    const match = /^\/repos\/([^/]+)\/([^/]+)(\/git\/.*)?$/u.exec(path);
    const repo = match ? repos.get(`${match[1]}/${match[2]}`) : undefined;
    if (!match || !repo || (token.repos !== "all" && !token.repos.includes(repo.name)) || repo.owner !== token.login) return send(404, { message: "Not Found" });
    const git = match[3];
    if (!git) return method === "GET" ? send(200, repoView(repo)) : send(404, { message: "Not Found" });
    const ref = `/git/ref/heads/${repo.branch}`, refs = `/git/refs/heads/${repo.branch}`;
    if (method === "GET" && git === ref) return repo.head ? send(200, { ref: `refs/heads/${repo.branch}`, object: { sha: repo.head, type: "commit" } }) : send(409, { message: "Git Repository is empty." });
    let found: RegExpExecArray | null;
    if (method === "GET" && (found = /^\/git\/commits\/(\w+)$/u.exec(git))) {
      const commit = commitStore.get(found[1]!);
      return commit ? send(200, { sha: found[1], tree: { sha: commit.tree }, parents: commit.parents.map((sha) => ({ sha })) }) : send(404, { message: "Not Found" });
    }
    if (method === "GET" && (found = /^\/git\/trees\/(\w+)$/u.exec(git))) {
      const tree = trees.get(found[1]!);
      if (!tree) return send(404, { message: "Not Found" });
      const folders = new Set([...tree.keys()].flatMap((file) => file.split("/").slice(0, -1).map((_, at, parts) => parts.slice(0, at + 1).join("/"))));
      return send(200, { sha: found[1], truncated: false, tree: [...[...folders].map((folder) => ({ path: folder, type: "tree", mode: "040000", sha: sha1(folder) })), ...[...tree].map(([file, sha]) => ({ path: file, type: "blob", mode: "100644", sha }))] });
    }
    if (method === "GET" && (found = /^\/git\/blobs\/(\w+)$/u.exec(git))) {
      const bytes = blobStore.get(found[1]!);
      return bytes ? send(200, { sha: found[1], size: bytes.length, encoding: "base64", content: bytes.toString("base64").replace(/.{60}/gu, "$&\n") }) : send(404, { message: "Not Found" });
    }
    if (method === "POST" && git === "/git/blobs") return send(201, { sha: putBlob(Buffer.from(String(input.content), "base64")) });
    if (method === "POST" && git === "/git/trees") {
      const files = new Map(input.base_tree ? trees.get(String(input.base_tree)) : []);
      for (const entry of input.tree as Array<{ path: string; sha: string }>) {
        if (!blobStore.has(entry.sha)) return send(422, { message: "tree.sha is not a valid blob" });
        files.set(entry.path, entry.sha);
      }
      return send(201, { sha: putTree(files) });
    }
    if (method === "POST" && git === "/git/commits") return send(201, { sha: putCommit(String(input.tree), input.parents as string[], String(input.message)) });
    if (method === "PATCH" && git === refs) {
      if (hold) {
        const held = hold;
        await new Promise<void>((resolve) => { held.waiting.push(resolve); if (held.waiting.length >= held.count) { hold = null; held.waiting.forEach((go) => go()); } });
      }
      const sha = String(input.sha);
      if (!repo.head || (input.force !== true && !descends(sha, repo.head))) return send(422, { message: "Update is not a fast forward" });
      repo.head = sha;
      return send(200, { ref: `refs/heads/${repo.branch}`, object: { sha, type: "commit" } });
    }
    if (method === "POST" && git === "/git/refs") {
      if (repo.head) return send(422, { message: "Reference already exists" });
      repo.head = String(input.sha);
      return send(201, { ref: input.ref, object: { sha: repo.head, type: "commit" } });
    }
    return send(404, { message: "Not Found" });
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    requests.push(`${method} ${url.pathname}`);
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    void (async () => {
      if (url.pathname.startsWith("/login/")) {
        if (!deviceFlow(url.pathname, await body(req), send)) send(404, { message: "Not Found" });
        return;
      }
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      await api(method, url.pathname, req, send, res).finally(() => { inFlight--; });
    })().catch((error: unknown) => send(500, { message: String(error) }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const hosts: GitHubHosts = { api: base, web: base };

  return {
    hosts, requests,
    peakInFlight: () => { const seen = peak; peak = inFlight; return seen; },
    addUser: (login) => { users.set(login, 1000 + users.size); },
    addToken(login, { repos: allowed = "all", canCreate = true } = {}) {
      const token = `github_pat_${randomBytes(18).toString("hex")}`;
      tokens.set(token, { login, repos: allowed, canCreate });
      return token;
    },
    revoke: (token) => { const held = tokens.get(token); if (held) held.revoked = true; },
    tokensIssued: () => [...tokens.keys()],
    approve(userCode, login) {
      const code = [...codes.values()].find((one) => one.user === userCode);
      if (!code) throw new Error(`no device code ${userCode}`);
      code.approved = login;
    },
    expireTokens: (ms) => { expiring = ms; },
    expireNow: (token) => { const held = tokens.get(token); if (held) held.expiresAt = now(); },
    renewals: () => renewals,
    slowDownNext: (times) => { slowDowns = times; },
    rateLimit: (next) => { limit = { ...next }; },
    holdBranchMoves: (count) => { hold = { count, waiting: [] }; },
    makeRepo: (owner, name, { private: isPrivate = true } = {}) => { makeRepo(owner, name, true, isPrivate); },
    files(owner, name) {
      const head = repos.get(`${owner}/${name}`)?.head;
      const tree = head ? trees.get(commitStore.get(head)!.tree)! : new Map<string, string>();
      return new Map([...tree].map(([file, sha]) => [file, blobStore.get(sha)!]));
    },
    blobs: () => [...blobStore.values()],
    commits(owner, name) {
      let count = 0;
      for (let sha = repos.get(`${owner}/${name}`)?.head; sha; sha = commitStore.get(sha)?.parents[0]) count++;
      return count;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Any request to a host other than this computer fails, so a test never reaches the real GitHub. */
export function localOnlyFetch(send: typeof fetch = fetch): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return Promise.reject(new Error(`a test tried to reach ${url.host}`));
    return send(input, init);
  };
}
