import { z } from "zod";

import { ownerOrAdmin } from "../request-auth.ts";
import { AccountSyncRefusal, type AccountSync } from "../sync/account.ts";
import { GitHubError } from "../sync/github.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const ACCOUNT_SYNC_PATH = "/api/account-sync";

const tokenSchema = z.object({ token: z.string().trim().min(1).max(500) }).strict();
const keySchema = z.object({ phrase: z.string().min(1).max(200) }).strict();
const policySchema = z.object({ work: z.boolean(), chatsFromHere: z.array(z.string().min(1).max(200)).max(500) }).strict();

/** `account`: null where this server is not the person's own computer (a Cloud home, a hosted workspace); every path
 * answers 404 there. Elsewhere, the owner's window or an admin-scoped session only. */
export function createAccountSyncRoutes(deps: { account: AccountSync | null }): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== ACCOUNT_SYNC_PATH && !path.startsWith(`${ACCOUNT_SYNC_PATH}/`)) return PASS;
    const account = deps.account;
    if (!account) return json(res, 404, { error: "Account sync runs on your own computer." });
    if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Only the owner of this computer can change account sync." });
    res.setHeader("cache-control", "no-store");
    const action = path.slice(ACCOUNT_SYNC_PATH.length);
    if (action === "" && method === "GET") return json(res, 200, account.view());
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    if (!/^application\/json\b/iu.test(String(req.headers["content-type"] ?? ""))) return json(res, 415, { error: "content-type must be application/json" });
    const body: unknown = await readBody(req, 4096).catch(() => null);
    const parsed = <T>(schema: z.ZodType<T>, what: string): T => {
      const result = schema.safeParse(body);
      if (!result.success) throw new AccountSyncRefusal(400, what);
      return result.data;
    };
    try {
      switch (action) {
        case "/github/start": return json(res, 200, await account.startSignIn());
        case "/github/poll": return json(res, 200, await account.pollSignIn());
        case "/token": return json(res, 200, await account.connectWithToken(parsed(tokenSchema, "Paste a GitHub token.").token));
        case "/key": return json(res, 200, await account.enterKey(parsed(keySchema, "Type the recovery phrase.").phrase));
        case "/policy": return json(res, 200, account.setPolicy(parsed(policySchema, "Send work (true or false) and chatsFromHere (bot ids).")));
        case "/sync-now": return json(res, 200, await account.syncNow());
        case "/disconnect": return json(res, 200, account.disconnect());
        default: return json(res, 404, { error: "no such account sync action" });
      }
    } catch (error) {
      if (error instanceof AccountSyncRefusal) return json(res, error.status, { error: error.message });
      if (error instanceof GitHubError) return json(res, error.trouble === "offline" || error.trouble === "rate-limited" ? 503 : 400, { error: error.message });
      throw error;
    }
  };
}
