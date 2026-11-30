import { z } from "zod";

import type { AccountSyncSignIn } from "../../shared/account-sync.ts";
import { GITHUB, gitHubApi, gitHubError, gitHubTransport, gitHubUser, openSyncRepo, type GitHubHosts } from "./github.ts";
import type { ProviderSignIn, SignInPoll, SyncProvider } from "./provider.ts";

/** The public client id of the "Edu Bot" OAuth App, with device flow on and no client secret. */
const EDU_BOT_GITHUB_CLIENT_ID = "Ov23lizHmDQw8KU6Am6Q";

export const gitHubClientId = (): string => process.env.OMB_GITHUB_CLIENT_ID?.trim() || EDU_BOT_GITHUB_CLIENT_ID;

export const NO_GITHUB_APP = "Sign-in with GitHub is not set up in this Edu Bot yet: paste a GitHub token instead.";

type DeviceCode = Extract<AccountSyncSignIn, { provider: "github" }>;

const codeSchema = z.object({ device_code: z.string().min(1), user_code: z.string().min(1), verification_uri: z.string().url(), expires_in: z.number().positive(), interval: z.number().nonnegative().optional() });
const tokenSchema = z.union([
  z.object({ access_token: z.string().min(1) }),
  z.object({ error: z.string(), interval: z.number().optional() }),
]);

export interface DeviceSignInOptions { clientId: string; hosts?: GitHubHosts; fetch?: typeof fetch; now?: () => number }

/** GitHub's device sign-in, one poll per call: a call sooner than GitHub's interval answers "pending" without asking it. */
export function deviceSignIn({ clientId, hosts = GITHUB, fetch: send = fetch, now = Date.now }: DeviceSignInOptions): ProviderSignIn {
  let flow: { device: string; code: DeviceCode; nextPollAt: number } | null = null;

  async function post(path: string, body: Record<string, string>): Promise<unknown> {
    let response: Response;
    try {
      response = await send(`${hosts.web}${path}`, { method: "POST", headers: { accept: "application/json", "content-type": "application/json", "user-agent": "Edu-Bot" }, body: JSON.stringify(body) });
    } catch {
      throw gitHubError("offline", "GitHub cannot be reached from this computer.");
    }
    if (!response.ok) throw gitHubError("refused", `GitHub refused the sign-in (${response.status}).`);
    return response.json().catch(() => null);
  }

  return {
    async start(): Promise<DeviceCode> {
      const parsed = codeSchema.safeParse(await post("/login/device/code", { client_id: clientId, scope: "repo" }));
      if (!parsed.success) throw gitHubError("refused", "GitHub answered the sign-in in an unexpected way.");
      const interval = (parsed.data.interval ?? 5) * 1000;
      const code: DeviceCode = { provider: "github", userCode: parsed.data.user_code, verificationUri: parsed.data.verification_uri, expiresAt: now() + parsed.data.expires_in * 1000, interval };
      flow = { device: parsed.data.device_code, code, nextPollAt: now() + interval };
      return code;
    },

    async poll(): Promise<SignInPoll> {
      if (!flow || now() >= flow.code.expiresAt) { flow = null; return { state: "expired" }; }
      if (now() < flow.nextPollAt) return { state: "pending", interval: flow.code.interval };
      const current = flow;
      const parsed = tokenSchema.safeParse(await post("/login/oauth/access_token", { client_id: clientId, device_code: current.device, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }));
      if (!parsed.success) throw gitHubError("refused", "GitHub answered the sign-in in an unexpected way.");
      if ("access_token" in parsed.data) { flow = null; return { state: "signed-in", secret: parsed.data.access_token }; }
      const { error, interval } = parsed.data;
      if (error === "slow_down") current.code.interval = interval !== undefined ? interval * 1000 : current.code.interval + 5000;
      if (error === "authorization_pending" || error === "slow_down") {
        current.nextPollAt = now() + current.code.interval;
        return { state: "pending", interval: current.code.interval };
      }
      flow = null;
      if (error === "access_denied") return { state: "denied" };
      if (error === "expired_token") return { state: "expired" };
      throw gitHubError("refused", `GitHub stopped the sign-in (${error}).`);
    },

    cancel(): void {
      flow = null;
    },
  };
}

export interface GitHubProviderOptions { clientId?: string; hosts?: GitHubHosts; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number }

/** GitHub as the place sync lives: the private repo `edu-bot-sync`, signed in with the device code or a pasted token. */
export function gitHubProvider({ clientId = gitHubClientId(), hosts = GITHUB, fetch: send = fetch, sleep, now = Date.now }: GitHubProviderOptions = {}): SyncProvider {
  return {
    id: "github",
    signIn: clientId ? deviceSignIn({ clientId, hosts, fetch: send, now }) : null,
    async open(token, device) {
      const api = gitHubApi({ token, hosts, fetch: send, sleep, now });
      const user = await gitHubUser(api);
      const repo = await openSyncRepo(api, user.login);
      return { account: { provider: "github", id: String(user.id), label: user.login }, transport: gitHubTransport(api, repo, device) };
    },
  };
}
