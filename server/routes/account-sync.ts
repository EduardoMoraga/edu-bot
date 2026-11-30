import { z } from "zod";

import type { AccountSyncErrorCode } from "../../shared/account-sync.ts";
import { ownerOrAdmin } from "../request-auth.ts";
import { AccountSyncRefusal, GITHUB_CODES, type AccountSync } from "../sync/account.ts";
import { GitHubError } from "../sync/github.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const ACCOUNT_SYNC_PATH = "/api/account-sync";

const id = z.string().min(1).max(200);
const tokenSchema = z.object({ token: z.string().trim().min(1).max(500) }).strict();
const keySchema = z.object({ phrase: z.string().min(1).max(200) }).strict();
const policySchema = z.object({ work: z.boolean(), chatsFromHere: z.array(id).max(500) }).strict();
const dismissSchema = z.object({ id }).strict();
const routineSchema = z.object({ routineId: id, runsOn: z.string().regex(/^[\w-]{1,64}$/u) }).strict();
const askSchema = z.object({ computer: id }).strict();
const answerSchema = z.object({ id, give: z.boolean() }).strict();

const refuse = (status: number, code: AccountSyncErrorCode, error: string) => ({ status, body: { error, code } });

/** `account`: null where this server is not the person's own computer (a Cloud home, a hosted workspace); every path
 * answers 404 there. Elsewhere, the owner's window or an admin-scoped session only. Every refusal is `{ error, code }`. */
export function createAccountSyncRoutes(deps: { account: AccountSync | null }): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== ACCOUNT_SYNC_PATH && !path.startsWith(`${ACCOUNT_SYNC_PATH}/`)) return PASS;
    const account = deps.account;
    const send = ({ status, body }: ReturnType<typeof refuse>) => json(res, status, body);
    if (!account) return send(refuse(404, "bad-request", "Account sync runs on your own computer."));
    if (!ownerOrAdmin(auth)) return send(refuse(403, "bad-request", "Only the owner of this computer can change account sync."));
    res.setHeader("cache-control", "no-store");
    const action = path.slice(ACCOUNT_SYNC_PATH.length);
    try {
      if (method === "GET" && action === "") return json(res, 200, account.view());
      if (method === "GET" && action === "/handoff") return json(res, 200, await account.handoffComputers());
      if (method !== "POST") return send(refuse(405, "bad-request", "method not allowed"));
      if (!/^application\/json\b/iu.test(String(req.headers["content-type"] ?? ""))) return send(refuse(415, "bad-request", "content-type must be application/json"));
      const body: unknown = await readBody(req, 4096).catch(() => null);
      const parsed = <T>(schema: z.ZodType<T>, what: string): T => {
        const result = schema.safeParse(body);
        if (!result.success) throw new AccountSyncRefusal(400, "bad-request", what);
        return result.data;
      };
      switch (action) {
        case "/github/start": return json(res, 200, await account.startSignIn());
        case "/github/poll": return json(res, 200, await account.pollSignIn());
        case "/token": return json(res, 200, await account.connectWithToken(parsed(tokenSchema, "Paste a GitHub token.").token));
        case "/key": return json(res, 200, await account.enterKey(parsed(keySchema, "Type the recovery phrase.").phrase));
        case "/policy": return json(res, 200, account.setPolicy(parsed(policySchema, "Send work (true or false) and chatsFromHere (bot ids).")));
        case "/notices/dismiss": return json(res, 200, account.dismissNotice(parsed(dismissSchema, "Send the notice's id.").id));
        case "/routine": { const ask = parsed(routineSchema, "Send routineId and runsOn."); return json(res, 200, account.placeRoutine(ask.routineId, ask.runsOn)); }
        case "/handoff/ask": return json(res, 200, await account.askKey(parsed(askSchema, "Send the computer's id.").computer));
        case "/handoff/check": return json(res, 200, await account.checkAsk());
        case "/handoff/answer": { const ask = parsed(answerSchema, "Send the ask's id and give (true or false)."); return json(res, 200, account.answerAsk(ask.id, ask.give)); }
        case "/sync-now": return json(res, 200, await account.syncNow());
        case "/disconnect": return json(res, 200, account.disconnect());
        default: return send(refuse(404, "bad-request", "no such account sync action"));
      }
    } catch (error) {
      if (error instanceof AccountSyncRefusal) return send(refuse(error.status, error.code, error.message));
      if (error instanceof GitHubError) return send(refuse(error.trouble === "offline" || error.trouble === "rate-limited" ? 503 : 400, GITHUB_CODES[error.trouble], error.message));
      throw error;
    }
  };
}
