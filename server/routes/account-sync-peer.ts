import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

import type { AccountSyncErrorCode } from "../../shared/account-sync.ts";
import { json, readBody } from "../harness/http.ts";
import { requestSource } from "../request-auth.ts";
import type { SessionRegistry } from "../sessions.ts";
import { PEER_PATH, type AccountSync } from "../sync/account.ts";
import { readAskerKey } from "../sync/key-handoff.ts";
import type { TailnetTrust } from "../tailnet-trust.ts";

const askSchema = z.object({ publicKey: z.string().max(64), provider: z.enum(["google", "github"]), accountId: z.string().min(1).max(255), name: z.string().trim().min(1).max(60) }).strict();
const collectSchema = z.object({ id: z.string().uuid() }).strict();

export interface AccountSyncPeerDeps {
  account: AccountSync | null;
  /** Why this server never gives the key (a Cloud, a hosted workspace), else null. */
  unavailable: string | null;
  /** `tailnetCaller`: what Tailscale says about the computer on the other end of `req`. */
  caller: (req: IncomingMessage) => Promise<TailnetTrust>;
  attempts: Pick<SessionRegistry, "attemptAllowed" | "noteFailure">;
  log?: (line: string) => void;
}

/**
 * Security: another computer asks here for the sync key, with no session. It is answered only when Tailscale itself says
 * it is an untagged, not shared node of this computer's own Tailscale login that connected straight to the tailnet
 * listener, as for POST /api/auth/tailnet. The key leaves only sealed to the asker's own key, after the person said yes
 * here. JSON only, so a cross-site form cannot reach it without a preflight.
 */
export function createAccountSyncPeerRoute(deps: AccountSyncPeerDeps) {
  const log = deps.log ?? (() => {});
  return async function accountSyncPeerRoute(req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<boolean> {
    const action = path === `${PEER_PATH}/ask` ? "ask" : path === `${PEER_PATH}/collect` ? "collect" : null;
    if (!action) return false;
    res.setHeader("cache-control", "no-store");
    const refuse = (status: number, code: AccountSyncErrorCode, error: string) => { json(res, status, { error, code }); return true; };
    if (!deps.account || deps.unavailable) return refuse(404, "bad-request", "Account sync runs on your own computer.");
    if (method !== "POST") return refuse(405, "bad-request", "method not allowed");
    if (!/^application\/json\b/iu.test(String(req.headers["content-type"] ?? ""))) return refuse(415, "bad-request", "content-type must be application/json");
    const source = requestSource(req);
    const allowed = deps.attempts.attemptAllowed(source);
    if (!allowed.ok) return refuse(429, "handoff-not-trusted", "too many refused attempts; try again later");
    const trust = await deps.caller(req);
    if (!trust.ok) {
      deps.attempts.noteFailure(source);
      log(`account sync: a key ask from ${source} was refused: ${trust.reason}`);
      return refuse(403, "handoff-not-trusted", "this computer gives the sync key only to its owner's own computers on Tailscale");
    }
    const body: unknown = await readBody(req, 4096).catch(() => null);
    if (action === "collect") {
      const parsed = collectSchema.safeParse(body);
      if (!parsed.success) return refuse(400, "bad-request", "send the ask's id");
      json(res, 200, deps.account.giver.collect(trust.node.stableId, parsed.data.id));
      return true;
    }
    const parsed = askSchema.safeParse(body);
    const publicKey = parsed.success ? readAskerKey(parsed.data.publicKey) : null;
    if (!parsed.success || !publicKey) return refuse(400, "bad-request", "send publicKey, provider, accountId and name");
    const asked = deps.account.giver.ask(trust.node.stableId, { ...parsed.data, publicKey });
    if (!asked.ok) return refuse(409, asked.code, "this computer cannot give the sync key for that ask");
    json(res, 200, { id: asked.id, expiresAt: asked.expiresAt });
    return true;
  };
}
