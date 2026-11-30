import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";

import type { AccountSyncSignIn } from "../../shared/account-sync.ts";
import { serverLine, type ServerLineKey } from "../server-lines.ts";
import { ProviderError, type ProviderSignIn, type ProviderTrouble, type SignInPoll, type SyncAccount } from "./provider.ts";

/** The public client id of the "Edu Bot desktop" OAuth client, a Desktop app client of Google Cloud. */
const EDU_BOT_GOOGLE_CLIENT_ID = "256402019724-ls4ra3nhsmli63lbsp2o0ie2aei26sv8.apps.googleusercontent.com";

declare const __EDU_BOT_GOOGLE_CLIENT_SECRET__: string | undefined;
// Security: the release build bakes this in from the Actions secret EDU_BOT_GOOGLE_CLIENT_SECRET; it is never committed.
// Google treats a desktop client's secret as public (RFC 8252 §8.5): PKCE, `state` and the loopback redirect guard sign-in.
const BUILT_IN_SECRET = typeof __EDU_BOT_GOOGLE_CLIENT_SECRET__ === "string" ? __EDU_BOT_GOOGLE_CLIENT_SECRET__ : "";

export const googleClientId = (): string => process.env.OMB_GOOGLE_CLIENT_ID?.trim() || EDU_BOT_GOOGLE_CLIENT_ID;
export const googleClientSecret = (): string => process.env.OMB_GOOGLE_CLIENT_SECRET?.trim() || BUILT_IN_SECRET;

export interface GoogleHosts { accounts: string; oauth: string; api: string }
export const GOOGLE: GoogleHosts = { accounts: "https://accounts.google.com", oauth: "https://oauth2.googleapis.com", api: "https://www.googleapis.com" };
export const GOOGLE_SCOPE = "openid email https://www.googleapis.com/auth/drive.appdata";

export const SIGN_IN_MS = 5 * 60_000;
const POLL_MS = 1000;
const EARLY_REFRESH_MS = 60_000;

export const googleError = (trouble: ProviderTrouble, message: string, retryAt?: number) => new ProviderError("google", trouble, message, retryAt);

export interface GoogleClient { id: string; secret: string; hosts: GoogleHosts; fetch: typeof fetch; now: () => number }

const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().positive(), refresh_token: z.string().min(1).optional(), id_token: z.string().min(1).optional() });
const claimsSchema = z.object({ sub: z.string().min(1).max(255), email: z.string().min(3).max(320), aud: z.string() });
const errorSchema = z.object({ error: z.string().regex(/^[a-z_]{1,64}$/u) });

async function tokenCall(client: GoogleClient, grant: Record<string, string>): Promise<z.infer<typeof tokenSchema>> {
  let response: Response;
  try {
    response = await client.fetch(`${client.hosts.oauth}/token`, {
      method: "POST", redirect: "error", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, ...grant }).toString(),
    });
  } catch {
    throw googleError("offline", "Google cannot be reached from this computer.");
  }
  if (response.status >= 500) throw googleError("offline", "Google is not answering right now.");
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = errorSchema.safeParse(body);
    if (error.success && error.data.error === "invalid_grant" && grant.grant_type === "refresh_token") throw googleError("signed-out", "Google signed this computer out. Connect again.");
    throw googleError("refused", `Google refused the sign-in (${error.success ? error.data.error : response.status}).`);
  }
  const parsed = tokenSchema.safeParse(body);
  if (!parsed.success) throw googleError("refused", "Google answered the sign-in in an unexpected way.");
  return parsed.data;
}

/** Security: the id_token comes straight from Google's token endpoint over TLS, so its signature is not checked (OpenID
 * Connect Core 1.0 §3.1.3.7); it must still be for this client. */
export function idTokenAccount(idToken: string, clientId: string): SyncAccount {
  let claims: unknown = null;
  try { claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")); } catch { claims = null; }
  const parsed = claimsSchema.safeParse(claims);
  if (!parsed.success || parsed.data.aud !== clientId) throw googleError("refused", "Google did not say which account signed in to Edu Bot.");
  return { provider: "google", id: parsed.data.sub, label: parsed.data.email };
}

interface Session { refreshToken: string; account: SyncAccount | null; access: { token: string; expiresAt: number } | null }

/** Access tokens live only in memory, for the one refresh token in use, and are refreshed a minute before they expire. */
export function googleTokens(client: GoogleClient) {
  let session: Session | null = null;

  const held = (tokens: z.infer<typeof tokenSchema>) => ({ token: tokens.access_token, expiresAt: client.now() + tokens.expires_in * 1000 });

  function sessionFor(refreshToken: string): Session {
    if (session?.refreshToken !== refreshToken) session = { refreshToken, account: null, access: null };
    return session;
  }

  async function refresh(current: Session): Promise<void> {
    const tokens = await tokenCall(client, { grant_type: "refresh_token", refresh_token: current.refreshToken });
    current.access = held(tokens);
    if (tokens.id_token) current.account = idTokenAccount(tokens.id_token, client.id);
  }

  return {
    /** What a sign-in's code exchange gave, so the first open needs no refresh. */
    seed(tokens: z.infer<typeof tokenSchema> & { refresh_token: string; id_token: string }): void {
      session = { refreshToken: tokens.refresh_token, account: idTokenAccount(tokens.id_token, client.id), access: held(tokens) };
    },
    for(refreshToken: string) {
      const current = sessionFor(refreshToken);
      return {
        async accessToken(): Promise<string> {
          if (!current.access || client.now() >= current.access.expiresAt - EARLY_REFRESH_MS) await refresh(current);
          return current.access!.token;
        },
        drop(): void { current.access = null; },
        async account(): Promise<SyncAccount> {
          if (!current.account) await refresh(current);
          if (!current.account) throw googleError("refused", "Google did not say which account signed in to Edu Bot.");
          return current.account;
        },
      };
    },
  };
}

export type GoogleTokens = ReturnType<typeof googleTokens>;
export type GoogleSession = ReturnType<GoogleTokens["for"]>;

const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
const sameText = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const escapeHtml = (text: string) => text.replace(/[&<>"']/gu, (char) => `&#${char.charCodeAt(0)};`);
function page(res: ServerResponse, status: number, language: string | undefined, key: ServerLineKey): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", connection: "close",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", "x-content-type-options": "nosniff",
  });
  res.end(`<!doctype html><html lang="${escapeHtml(language ?? "en")}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Edu Bot</title>`
    + `<body style="font:16px/1.5 system-ui,sans-serif;color-scheme:light dark;max-width:28rem;margin:20vh auto;padding:0 16px;text-align:center"><p>${escapeHtml(serverLine(language, key))}</p></body></html>`);
}

interface Flow {
  server: Server;
  state: string;
  verifier: string;
  redirect: string;
  language: string | undefined;
  timer: ReturnType<typeof setTimeout>;
  ended: SignInPoll | null;
  exchange: Promise<SignInPoll> | null;
}

/**
 * Google's sign-in for desktop apps (RFC 8252): the system browser opens Google's page, and Google sends it back to a
 * listener on 127.0.0.1 at a random port, which takes one `GET /?code&state` with this sign-in's `state`. The code is
 * exchanged with this sign-in's PKCE verifier. The listener closes when the browser came back, on cancel, or after
 * `timeoutMs`.
 */
export function loopbackSignIn(client: GoogleClient, options: { tokens: GoogleTokens; timeoutMs?: number }): ProviderSignIn {
  const timeoutMs = options.timeoutMs ?? SIGN_IN_MS;
  let flow: Flow | null = null;

  function close(current: Flow): void {
    clearTimeout(current.timer);
    current.server.close();
    current.server.closeIdleConnections();
  }

  async function exchange(current: Flow, code: string): Promise<SignInPoll> {
    const tokens = await tokenCall(client, { grant_type: "authorization_code", code, code_verifier: current.verifier, redirect_uri: current.redirect });
    if (!tokens.refresh_token || !tokens.id_token) throw googleError("refused", "Google did not give Edu Bot a lasting sign-in.");
    options.tokens.seed({ ...tokens, refresh_token: tokens.refresh_token, id_token: tokens.id_token });
    return { state: "signed-in", secret: { token: tokens.refresh_token } };
  }

  function answer(current: Flow, req: IncomingMessage, res: ServerResponse): void {
    if (!LOOPBACK.has(req.socket.remoteAddress ?? "")) { req.socket.destroy(); return; }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || url.pathname !== "/") return page(res, 404, current.language, "server.accountSync.googleWrongPage");
    const state = url.searchParams.get("state");
    if (!state || !sameText(state, current.state)) return page(res, 400, current.language, "server.accountSync.googleWrongPage");
    if (current.exchange || current.ended) return page(res, 200, current.language, "server.accountSync.googleDone");
    const code = url.searchParams.get("code");
    clearTimeout(current.timer);
    if (!code) {
      current.ended = { state: "denied" };
      page(res, 200, current.language, "server.accountSync.googleDenied");
    } else {
      current.exchange = exchange(current, code);
      current.exchange.catch(() => {});
      page(res, 200, current.language, "server.accountSync.googleDone");
    }
    res.once("finish", () => close(current));
  }

  return {
    async start(language): Promise<Extract<AccountSyncSignIn, { provider: "google" }>> {
      if (flow) close(flow);
      flow = null;
      const server = createServer();
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
      const verifier = randomBytes(48).toString("base64url");
      const current: Flow = {
        server, verifier, language, state: randomBytes(24).toString("base64url"), redirect: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        timer: setTimeout(() => { current.ended ??= { state: "expired" }; close(current); }, timeoutMs), ended: null, exchange: null,
      };
      current.timer.unref();
      server.on("request", (req, res) => answer(current, req, res));
      flow = current;
      const url = new URL("/o/oauth2/v2/auth", client.hosts.accounts);
      url.search = new URLSearchParams({
        client_id: client.id, redirect_uri: current.redirect, response_type: "code", scope: GOOGLE_SCOPE, access_type: "offline", prompt: "consent",
        code_challenge: challengeOf(verifier), code_challenge_method: "S256", state: current.state,
      }).toString();
      return { provider: "google", authUrl: url.toString(), expiresAt: client.now() + timeoutMs, interval: POLL_MS };
    },

    async poll(): Promise<SignInPoll> {
      const current = flow;
      if (!current) return { state: "expired" };
      if (!current.exchange && !current.ended) return { state: "pending", interval: POLL_MS };
      flow = null;
      close(current);
      return current.exchange ? current.exchange : current.ended!;
    },

    cancel(): void {
      if (flow) close(flow);
      flow = null;
    },
  };
}
