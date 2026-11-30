// Google as account sync uses it, served from memory on 127.0.0.1: the OAuth consent redirect, the token endpoint (code
// exchange with PKCE, refresh), and Drive v3's file endpoints over an in-memory app folder per person.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { GoogleHosts } from "../sync/google-signin.ts";

export const FAKE_GOOGLE_CLIENT = { id: "fake-edu-bot.apps.googleusercontent.com", secret: "GOCSPX-fake-client-secret-0123456789" };
const APP_DATA_SCOPE = "https://www.googleapis.com/auth/drive.appdata";

interface User { email: string; sub: string }
interface Code { user: User; challenge: string; redirect: string; used: boolean }
interface DriveFile { id: string; name: string; createdTime: string; bytes: Buffer }
interface Limit { times: number; status: 403 | 429; reason?: string; retryAfter?: number }
interface Failure { times: number; match: (method: string, path: string) => boolean }

export interface FakeGoogle {
  hosts: GoogleHosts;
  /** Every request as `METHOD /path`, in order. */
  requests: string[];
  /** Every consent page's query, in order. */
  consents: URLSearchParams[];
  peakInFlight(): number;
  addUser(email: string): User;
  /** The person on Google's page: signs in as `email` and allows, or says no. Answers where Google sends the browser. */
  consent(authUrl: string, as: string | { deny: true }): Promise<string>;
  /** Every refresh token handed out, and every access token. */
  tokensIssued(): string[];
  /** Refreshing it answers `invalid_grant` from now on: the person removed Edu Bot's access. */
  revoke(refreshToken: string): void;
  /** Every access token handed out so far stops working, as when they expire early. */
  expireAccessTokens(): void;
  rateLimit(limit: Limit): void;
  /** The next `times` requests that `match` answer 500. */
  failNext(match: Failure["match"], times?: number): void;
  /** The next `count` file creates wait until all of them have arrived, so they race. */
  holdCreates(count: number): void;
  /** The next id_token is made for another app's client id. */
  wrongAudienceNext(): void;
  /** A person's app folder: each file with its name, id and bytes. */
  files(email: string): DriveFile[];
  close(): Promise<void>;
}

const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
const jwtPart = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

function multipartParts(body: Buffer, contentType: string): Buffer[] {
  const boundary = /boundary=([^;]+)/u.exec(contentType)?.[1];
  if (!boundary) return [];
  const marker = Buffer.from(`--${boundary}`);
  const parts: Buffer[] = [];
  let at = body.indexOf(marker);
  while (at !== -1) {
    const next = body.indexOf(marker, at + marker.length);
    if (next === -1) break;
    const part = body.subarray(at + marker.length + 2, next - 2);
    const split = part.indexOf("\r\n\r\n");
    parts.push(part.subarray(split + 4));
    at = next;
  }
  return parts;
}

export async function startFakeGoogle(options: { now?: () => number; pageSize?: number } = {}): Promise<FakeGoogle> {
  const now = options.now ?? Date.now;
  const pageSize = options.pageSize ?? 3;
  const users = new Map<string, User>();
  const codes = new Map<string, Code>();
  const refreshTokens = new Map<string, { user: User; revoked: boolean }>();
  const accessTokens = new Map<string, { user: User; expiresAt: number; expired: boolean }>();
  const folders = new Map<string, DriveFile[]>();
  const requests: string[] = [];
  const consents: URLSearchParams[] = [];
  let limit: Limit | null = null;
  const failures: Failure[] = [];
  let hold: { count: number; waiting: Array<() => void> } | null = null;
  let inFlight = 0, peak = 0, serial = 0;
  let wrongAudience = false;

  const audience = () => { const other = wrongAudience; wrongAudience = false; return other ? "someone-else.apps.googleusercontent.com" : FAKE_GOOGLE_CLIENT.id; };
  const idToken = (user: User) => `${jwtPart({ alg: "RS256", typ: "JWT" })}.${jwtPart({ iss: "https://accounts.google.com", aud: audience(), sub: user.sub, email: user.email, email_verified: true, iat: Math.floor(now() / 1000), exp: Math.floor(now() / 1000) + 3600 })}.c2lnbmF0dXJl`;
  const access = (user: User) => {
    const token = `ya29.${randomBytes(24).toString("base64url")}`;
    accessTokens.set(token, { user, expiresAt: now() + 3600_000, expired: false });
    return token;
  };

  async function body(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  function token(form: URLSearchParams, send: (status: number, value: unknown) => void): void {
    if (form.get("client_id") !== FAKE_GOOGLE_CLIENT.id || form.get("client_secret") !== FAKE_GOOGLE_CLIENT.secret) return send(401, { error: "invalid_client" });
    if (form.get("grant_type") === "authorization_code") {
      const code = codes.get(form.get("code") ?? "");
      if (!code || code.used || code.redirect !== form.get("redirect_uri")) return send(400, { error: "invalid_grant" });
      if (challengeOf(form.get("code_verifier") ?? "") !== code.challenge) return send(400, { error: "invalid_grant", error_description: "Invalid code verifier." });
      code.used = true;
      const refresh = `1//${randomBytes(30).toString("base64url")}`;
      refreshTokens.set(refresh, { user: code.user, revoked: false });
      return send(200, { access_token: access(code.user), expires_in: 3599, refresh_token: refresh, id_token: idToken(code.user), scope: `openid ${APP_DATA_SCOPE} https://www.googleapis.com/auth/userinfo.email`, token_type: "Bearer" });
    }
    if (form.get("grant_type") === "refresh_token") {
      const held = refreshTokens.get(form.get("refresh_token") ?? "");
      if (!held || held.revoked) return send(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
      return send(200, { access_token: access(held.user), expires_in: 3599, id_token: idToken(held.user), scope: APP_DATA_SCOPE, token_type: "Bearer" });
    }
    send(400, { error: "unsupported_grant_type" });
  }

  async function drive(method: string, url: URL, req: IncomingMessage, res: ServerResponse, send: (status: number, value: unknown) => void): Promise<void> {
    const failure = failures.find((one) => one.times > 0 && one.match(method, url.pathname));
    if (failure) { failure.times--; return send(500, { error: { code: 500, message: "Internal Error" } }); }
    if (limit && limit.times > 0) {
      limit.times--;
      if (limit.retryAfter !== undefined) res.setHeader("retry-after", String(limit.retryAfter));
      return send(limit.status, { error: { code: limit.status, message: "Rate Limit Exceeded", errors: [{ domain: "usageLimits", reason: limit.reason ?? "userRateLimitExceeded" }] } });
    }
    const held = accessTokens.get(String(req.headers.authorization ?? "").replace(/^Bearer /u, ""));
    if (!held || held.expired || now() >= held.expiresAt) return send(401, { error: { code: 401, message: "Request had invalid authentication credentials." } });
    const folder = folders.get(held.user.sub) ?? [];
    folders.set(held.user.sub, folder);
    const fileId = /^\/(?:upload\/)?drive\/v3\/files\/([\w-]+)$/u.exec(url.pathname)?.[1];
    if (method === "GET" && url.pathname === "/drive/v3/files") {
      if (url.searchParams.get("spaces") !== "appDataFolder") return send(403, { error: { code: 403, message: "The granted scopes do not give access to all of the requested spaces." } });
      const from = Number(url.searchParams.get("pageToken") ?? 0);
      const size = Math.min(Number(url.searchParams.get("pageSize") ?? 100), pageSize);
      const page = folder.slice(from, from + size);
      return send(200, { files: page.map(({ id, name, createdTime }) => ({ id, name, createdTime })), ...(from + size < folder.length ? { nextPageToken: String(from + size) } : {}) });
    }
    if (method === "POST" && url.pathname === "/upload/drive/v3/files" && url.searchParams.get("uploadType") === "multipart") {
      const [meta, media] = multipartParts(await body(req), String(req.headers["content-type"] ?? ""));
      const metadata = JSON.parse(meta?.toString("utf8") ?? "{}") as { name?: string; parents?: string[] };
      if (!metadata.name || metadata.parents?.join() !== "appDataFolder" || !media) return send(400, { error: { code: 400, message: "Bad upload" } });
      if (hold) {
        const waiting = hold;
        await new Promise<void>((resolve) => { waiting.waiting.push(resolve); if (waiting.waiting.length >= waiting.count) { hold = null; waiting.waiting.forEach((go) => go()); } });
      }
      const file: DriveFile = { id: `1${(serial++).toString(36).padStart(4, "0")}${randomBytes(12).toString("base64url")}`, name: metadata.name, createdTime: new Date(now()).toISOString(), bytes: Buffer.from(media) };
      folder.push(file);
      return send(200, { kind: "drive#file", id: file.id, name: file.name });
    }
    const file = fileId ? folder.find((one) => one.id === fileId) : undefined;
    if (fileId && !file) return send(404, { error: { code: 404, message: `File not found: ${fileId}.` } });
    if (method === "GET" && file && url.searchParams.get("alt") === "media") { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(file.bytes); return; }
    if (method === "PATCH" && file && url.pathname.startsWith("/upload/") && url.searchParams.get("uploadType") === "media") {
      file.bytes = await body(req);
      return send(200, { kind: "drive#file", id: file.id, name: file.name });
    }
    if (method === "DELETE" && file) { folder.splice(folder.indexOf(file), 1); res.writeHead(204); res.end(); return; }
    send(404, { error: { code: 404, message: "Not Found" } });
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    requests.push(`${method} ${url.pathname}`);
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    void (async () => {
      if (method === "GET" && url.pathname === "/o/oauth2/v2/auth") return send(400, { error: "use fake.consent" });
      if (method === "POST" && url.pathname === "/token") return token(new URLSearchParams((await body(req)).toString("utf8")), send);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      await drive(method, url, req, res, send).finally(() => { inFlight--; });
    })().catch((error: unknown) => send(500, { error: String(error) }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    hosts: { accounts: base, oauth: base, api: base }, requests, consents,
    peakInFlight: () => { const seen = peak; peak = inFlight; return seen; },
    addUser(email) {
      const user = { email, sub: `1${String(100000 + users.size).padStart(20, "0")}` };
      users.set(email, user);
      return user;
    },
    async consent(authUrl, as) {
      const url = new URL(authUrl);
      if (`${url.origin}${url.pathname}` !== `${base}/o/oauth2/v2/auth`) throw new Error(`not Google's consent page: ${url.origin}${url.pathname}`);
      const query = url.searchParams;
      consents.push(query);
      const redirect = query.get("redirect_uri") ?? "";
      if (query.get("client_id") !== FAKE_GOOGLE_CLIENT.id || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(redirect) || query.get("response_type") !== "code"
        || query.get("code_challenge_method") !== "S256" || !query.get("code_challenge") || !query.get("state") || !query.get("scope")?.split(" ").includes(APP_DATA_SCOPE)) {
        throw new Error(`Google would refuse this consent page: ${authUrl}`);
      }
      const back = new URL(`${redirect}/`);
      back.searchParams.set("state", query.get("state")!);
      if (typeof as !== "string") { back.searchParams.set("error", "access_denied"); return back.toString(); }
      const user = users.get(as);
      if (!user) throw new Error(`no Google user ${as}`);
      const code = `4/${randomBytes(24).toString("base64url")}`;
      codes.set(code, { user, challenge: query.get("code_challenge")!, redirect, used: false });
      back.searchParams.set("code", code);
      back.searchParams.set("scope", query.get("scope")!);
      return back.toString();
    },
    tokensIssued: () => [...refreshTokens.keys(), ...accessTokens.keys()],
    revoke: (refreshToken) => { const held = refreshTokens.get(refreshToken); if (held) held.revoked = true; },
    expireAccessTokens: () => { for (const held of accessTokens.values()) held.expired = true; },
    rateLimit: (next) => { limit = { ...next }; },
    failNext: (match, times = 1) => { failures.push({ match, times }); },
    holdCreates: (count) => { hold = { count, waiting: [] }; },
    wrongAudienceNext: () => { wrongAudience = true; },
    files: (email) => [...folders.get(users.get(email)?.sub ?? "") ?? []],
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
