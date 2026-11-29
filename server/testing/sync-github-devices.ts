import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, vi } from "vitest";

import type { AccountSyncConnected, AccountSyncDeviceCode, AccountSyncView } from "../../shared/account-sync.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createAccountSyncPeerRoute } from "../routes/account-sync-peer.ts";
import type { TailnetPeer } from "../sync/account.ts";
import type { TailnetTrust } from "../tailnet-trust.ts";
import { localOnlyFetch, startFakeGitHubSync } from "./fake-github-sync.ts";
import { dataDevice } from "./sync-devices.ts";

export const OWNER: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

/** Computers that sync through a fake GitHub on 127.0.0.1, each behind its own /api/account-sync listener. Nothing here
 * reaches another host: fetch fails for any host but this computer. */
export async function gitHubWorld() {
  let clock = Math.ceil(Date.now() / 1000) * 1000;
  const now = () => clock;
  const fake = await startFakeGitHubSync({ now });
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
  async function device(name: string, options: { pathRoot?: string; work?: boolean; auth?: RequestAuth; tailnetPeers?: () => Promise<TailnetPeer[]>; caller?: () => TailnetTrust } = {}) {
    const made = await dataDevice(name, { ...options, now });
    const busy = new Set<string>();
    const vault = new made.VaultStore({ dataDir: made.data });
    const account = made.createAccountSync({
      dataDir: made.data, local: { store: made.store, routines: made.routines, pathRoot: options.pathRoot, busy: (threadId) => busy.has(threadId) },
      vault, hosts: fake.hosts, fetch, now, clientId: "Iv1.fake-edu-bot", log: (line) => logs.push(line),
      sleep: async (ms) => { waits.push(ms); }, tailnetPeers: options.tailnetPeers,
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
        const code = await ok<AccountSyncDeviceCode>("POST", "/github/start", {});
        fake.approve(code.userCode, login);
        clock += code.interval;
        const polled = await ok<AccountSyncConnected>("POST", "/github/poll", {});
        expect(polled.state).toBe("connected");
        return polled;
      },
      sync: () => ok("POST", "/sync-now", {}),
      close() { account.close(); made.close(); },
    };
    devices.push(computer);
    return computer;
  }

  return {
    fake, logs, responses, waits, device, now,
    advance(ms: number) { clock += ms; },
    setOffline(value: boolean) { offline = value; },
    async close() {
      for (const one of devices.splice(0)) one.close();
      await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
      await fake.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    },
  };
}

export type GitHubWorld = Awaited<ReturnType<typeof gitHubWorld>>;
export type GitHubDevice = Awaited<ReturnType<GitHubWorld["device"]>>;
