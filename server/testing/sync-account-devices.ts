import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, vi } from "vitest";

import type { AccountSyncConnected, AccountSyncPoll, AccountSyncSignIn, AccountSyncView } from "../../shared/account-sync.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createAccountSyncPeerRoute } from "../routes/account-sync-peer.ts";
import type { TailnetPeer } from "../sync/account.ts";
import type { TailnetTrust } from "../tailnet-trust.ts";
import { localOnlyFetch, startFakeGitHubSync } from "./fake-github-sync.ts";
import { FAKE_GOOGLE_CLIENT, startFakeGoogle } from "./fake-google.ts";
import { dataDevice } from "./sync-devices.ts";

export const OWNER: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

type GoogleSignIn = Extract<AccountSyncSignIn, { provider: "google" }>;

/** Computers that sync through a fake GitHub and a fake Google on 127.0.0.1, each behind its own /api/account-sync
 * listener. Nothing here reaches another host: fetch fails for any host but this computer. */
export async function accountWorld() {
  let clock = Math.ceil(Date.now() / 1000) * 1000;
  const now = () => clock;
  const fake = await startFakeGitHubSync({ now });
  const google = await startFakeGoogle({ now });
  let offline = false;
  const fetch = localOnlyFetch((input, init) => offline ? Promise.reject(new Error("offline")) : globalThis.fetch(input, init));
  vi.stubGlobal("fetch", localOnlyFetch(globalThis.fetch));
  const waits: number[] = [];
  const logs: string[] = [];
  const responses: string[] = [];
  const servers: Server[] = [];
  const devices: Array<{ close(): void; account: { close(): void } }> = [];
  for (const level of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => { logs.push(parts.map(String).join(" ")); });
  }

  /** `tailnetPeers`: what this computer finds on Tailscale. `caller`: what Tailscale says of a computer asking it for the key. */
  async function device(name: string, options: { pathRoot?: string; work?: boolean; auth?: RequestAuth; tailnetPeers?: () => Promise<TailnetPeer[]>; caller?: () => TailnetTrust; googleSignInMs?: number } = {}) {
    const made = await dataDevice(name, { ...options, now });
    const busy = new Set<string>();
    const vault = new made.VaultStore({ dataDir: made.data });
    const account = made.createAccountSync({
      dataDir: made.data, local: { store: made.store, routines: made.routines, pathRoot: options.pathRoot, busy: (threadId) => busy.has(threadId) },
      vault, fetch, now, log: (line) => logs.push(line), github: { hosts: fake.hosts, clientId: "Iv1.fake-edu-bot" },
      google: { hosts: google.hosts, clientId: FAKE_GOOGLE_CLIENT.id, clientSecret: FAKE_GOOGLE_CLIENT.secret, signInMs: options.googleSignInMs },
      sleep: async (ms) => { waits.push(ms); }, tailnetPeers: options.tailnetPeers, environmentId: `env-${name.toLowerCase()}`,
    });
    const routes = made.createAccountSyncRoutes({ account });
    const peer = createAccountSyncPeerRoute({ account, unavailable: null, log: (line) => logs.push(line),
      caller: async () => options.caller?.() ?? { ok: false, reason: "no Tailscale in this test" },
      attempts: { attemptAllowed: () => ({ ok: true }), noteFailure: () => {} } });
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (await peer(req, res, url.pathname, req.method ?? "GET")) return;
      await routes({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth: options.auth ?? OWNER, json, readBody });
      if (!res.writableEnded) json(res, 404, { error: "no route" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const base = `${origin}/api/account-sync`;

    async function call<T = AccountSyncView>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
      const response = await globalThis.fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await response.text();
      responses.push(text);
      return { status: response.status, body: JSON.parse(text) as T };
    }

    async function ok<T = AccountSyncView>(method: string, path: string, body?: unknown): Promise<T> {
      const answer = await call<T>(method, path, body);
      expect(answer.status, `${name} ${method} ${path}: ${JSON.stringify(answer.body)}`).toBe(200);
      return answer.body;
    }

    const computer = {
      ...made, vault, account, busy, call, ok, origin,
      /** GitHub's device code, typed on github.com as `login`. */
      async signIn(login: string): Promise<AccountSyncConnected> {
        const code = await ok<AccountSyncSignIn>("POST", "/signin/start", { provider: "github" });
        if (code.provider !== "github") throw new Error("GitHub's sign-in answered as another provider");
        fake.approve(code.userCode, login);
        clock += code.interval;
        const polled = await ok<AccountSyncConnected>("POST", "/signin/poll", {});
        expect(polled.state).toBe("connected");
        return polled;
      },
      /** Google's sign-in: its page opens, then sends the browser back to this computer. */
      startGoogle: async (language = "en") => ok<GoogleSignIn>("POST", "/signin/start", { provider: "google", language }),
      /** The browser on Google's page as `email`, or saying no; answers the page this computer showed when it came back. */
      async browser(started: GoogleSignIn, as: string | { deny: true }): Promise<{ status: number; text: string }> {
        const back = await google.consent(started.authUrl, as);
        const page = await globalThis.fetch(back);
        return { status: page.status, text: await page.text() };
      },
      async signInWithGoogle(email: string): Promise<AccountSyncConnected> {
        const started = await computer.startGoogle();
        expect((await computer.browser(started, email)).status).toBe(200);
        const polled = await ok<AccountSyncPoll>("POST", "/signin/poll", {});
        expect(polled.state, JSON.stringify(polled)).toBe("connected");
        return polled as AccountSyncConnected;
      },
      sync: () => ok("POST", "/sync-now", {}),
      close() { account.close(); made.close(); },
    };
    devices.push(computer);
    return computer;
  }

  return {
    fake, google, logs, responses, waits, device, now,
    advance(ms: number) { clock += ms; },
    setOffline(value: boolean) { offline = value; },
    async close() {
      for (const one of devices.splice(0)) one.close();
      await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
      await fake.close();
      await google.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    },
  };
}

export type AccountWorld = Awaited<ReturnType<typeof accountWorld>>;
export type AccountDevice = Awaited<ReturnType<AccountWorld["device"]>>;
