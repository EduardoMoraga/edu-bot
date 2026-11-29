import { z } from "zod";

import { GITHUB, GitHubError, type GitHubHosts } from "./github.ts";

/** The public client id of the "Edu Bot" OAuth App with device flow on. Empty until that app is registered. */
const EDU_BOT_GITHUB_CLIENT_ID = "";

export const gitHubClientId = (): string => process.env.OMB_GITHUB_CLIENT_ID?.trim() || EDU_BOT_GITHUB_CLIENT_ID;

export const NO_GITHUB_APP = "Sign-in with GitHub is not set up in this Edu Bot yet: paste a GitHub token instead.";

export interface DeviceCode { userCode: string; verificationUri: string; expiresAt: number; interval: number }

export type DevicePoll =
  | { state: "pending"; interval: number }
  | { state: "signed-in"; token: string }
  | { state: "expired" }
  | { state: "denied" };

const codeSchema = z.object({ device_code: z.string().min(1), user_code: z.string().min(1), verification_uri: z.string().url(), expires_in: z.number().positive(), interval: z.number().nonnegative().optional() });
const tokenSchema = z.union([
  z.object({ access_token: z.string().min(1) }),
  z.object({ error: z.string(), interval: z.number().optional() }),
]);

export interface DeviceSignInOptions { clientId: string; hosts?: GitHubHosts; fetch?: typeof fetch; now?: () => number }

/** GitHub's device sign-in, one poll per call: a call sooner than GitHub's interval answers "pending" without asking it. */
export function deviceSignIn({ clientId, hosts = GITHUB, fetch: send = fetch, now = Date.now }: DeviceSignInOptions) {
  let flow: { device: string; code: DeviceCode; nextPollAt: number } | null = null;

  async function post(path: string, body: Record<string, string>): Promise<unknown> {
    let response: Response;
    try {
      response = await send(`${hosts.web}${path}`, { method: "POST", headers: { accept: "application/json", "content-type": "application/json", "user-agent": "Edu-Bot" }, body: JSON.stringify(body) });
    } catch {
      throw new GitHubError("offline", "GitHub cannot be reached from this computer.");
    }
    if (!response.ok) throw new GitHubError("refused", `GitHub refused the sign-in (${response.status}).`);
    return response.json().catch(() => null);
  }

  return {
    async start(): Promise<DeviceCode> {
      const parsed = codeSchema.safeParse(await post("/login/device/code", { client_id: clientId, scope: "repo" }));
      if (!parsed.success) throw new GitHubError("refused", "GitHub answered the sign-in in an unexpected way.");
      const interval = (parsed.data.interval ?? 5) * 1000;
      const code = { userCode: parsed.data.user_code, verificationUri: parsed.data.verification_uri, expiresAt: now() + parsed.data.expires_in * 1000, interval };
      flow = { device: parsed.data.device_code, code, nextPollAt: now() + interval };
      return code;
    },

    async poll(): Promise<DevicePoll> {
      if (!flow || now() >= flow.code.expiresAt) { flow = null; return { state: "expired" }; }
      if (now() < flow.nextPollAt) return { state: "pending", interval: flow.code.interval };
      const current = flow;
      const parsed = tokenSchema.safeParse(await post("/login/oauth/access_token", { client_id: clientId, device_code: current.device, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }));
      if (!parsed.success) throw new GitHubError("refused", "GitHub answered the sign-in in an unexpected way.");
      if ("access_token" in parsed.data) { flow = null; return { state: "signed-in", token: parsed.data.access_token }; }
      const { error, interval } = parsed.data;
      if (error === "slow_down") current.code.interval = interval !== undefined ? interval * 1000 : current.code.interval + 5000;
      if (error === "authorization_pending" || error === "slow_down") {
        current.nextPollAt = now() + current.code.interval;
        return { state: "pending", interval: current.code.interval };
      }
      flow = null;
      if (error === "access_denied") return { state: "denied" };
      if (error === "expired_token") return { state: "expired" };
      throw new GitHubError("refused", `GitHub stopped the sign-in (${error}).`);
    },

    cancel(): void {
      flow = null;
    },
  };
}

export type DeviceSignIn = ReturnType<typeof deviceSignIn>;
