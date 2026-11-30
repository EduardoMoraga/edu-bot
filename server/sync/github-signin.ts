import { z } from "zod";

import type { AccountSyncSignIn } from "../../shared/account-sync.ts";
import { GITHUB, gitHubApi, gitHubError, gitHubTransport, gitHubUser, openSyncRepo, syncRepoName, type GitHubCredential, type GitHubHosts } from "./github.ts";
import type { ProviderSecret, ProviderSignIn, SignInPoll, SyncProvider } from "./provider.ts";

/** The public client id of the "Edu Bot" OAuth App, with device flow on and no client secret. */
const EDU_BOT_GITHUB_CLIENT_ID = "Ov23lizHmDQw8KU6Am6Q";

export const gitHubClientId = (): string => process.env.OMB_GITHUB_CLIENT_ID?.trim() || EDU_BOT_GITHUB_CLIENT_ID;

export const NO_GITHUB_APP = "Sign-in with GitHub is not set up in this Edu Bot yet: paste a GitHub token instead.";

type DeviceCode = Extract<AccountSyncSignIn, { provider: "github" }>;

const codeSchema = z.object({ device_code: z.string().min(1), user_code: z.string().min(1), verification_uri: z.string().url(), expires_in: z.number().positive(), interval: z.number().nonnegative().optional() });
const tokenSchema = z.union([
  z.object({ access_token: z.string().min(1), expires_in: z.number().positive().optional(), refresh_token: z.string().min(1).optional() }),
  z.object({ error: z.string(), interval: z.number().optional() }),
]);

/** GitHub's answer with a token. When the app's tokens expire, it comes with `expires_in` and a refresh token. */
function secretOf(tokens: { access_token: string; expires_in?: number; refresh_token?: string }, now: number): ProviderSecret {
  return tokens.refresh_token && tokens.expires_in
    ? { token: tokens.access_token, renew: { refresh: tokens.refresh_token, expiresAt: now + tokens.expires_in * 1000 } }
    : { token: tokens.access_token };
}

async function postToGitHub(send: typeof fetch, hosts: GitHubHosts, path: string, body: Record<string, string>): Promise<unknown> {
  let response: Response;
  try {
    response = await send(`${hosts.web}${path}`, { method: "POST", headers: { accept: "application/json", "content-type": "application/json", "user-agent": "Edu-Bot" }, body: JSON.stringify(body) });
  } catch {
    throw gitHubError("offline", "GitHub cannot be reached from this computer.");
  }
  if (response.status >= 500) throw gitHubError("offline", "GitHub is not answering right now.");
  if (!response.ok) throw gitHubError("refused", `GitHub refused the sign-in (${response.status}).`);
  return response.json().catch(() => null);
}

export interface DeviceSignInOptions { clientId: string; hosts?: GitHubHosts; fetch?: typeof fetch; now?: () => number }

/** GitHub's device sign-in, one poll per call: a call sooner than GitHub's interval answers "pending" without asking it. */
export function deviceSignIn({ clientId, hosts = GITHUB, fetch: send = fetch, now = Date.now }: DeviceSignInOptions): ProviderSignIn {
  let flow: { device: string; code: DeviceCode; nextPollAt: number } | null = null;
  const post = (path: string, body: Record<string, string>) => postToGitHub(send, hosts, path, body);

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
      if ("access_token" in parsed.data) { flow = null; return { state: "signed-in", secret: secretOf(parsed.data, now()) }; }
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

const RENEW_EARLY_MS = 5 * 60_000;

export interface RenewingOptions { clientId: string; hosts: GitHubHosts; fetch: typeof fetch; now: () => number; keep: (renewed: ProviderSecret, replaced: string) => void }

/** A device sign-in's token that renews itself five minutes before it expires, and once after GitHub refused it. One
 * renewal runs at a time: GitHub replaces the refresh token on every use, so a second one with the old token would fail. */
export function renewingToken(secret: ProviderSecret, { clientId, hosts, fetch: send, now, keep }: RenewingOptions): GitHubCredential {
  let held = secret;
  let renewing: Promise<string> | null = null;

  async function renew(refresh: string): Promise<string> {
    const parsed = tokenSchema.safeParse(await postToGitHub(send, hosts, "/login/oauth/access_token", { client_id: clientId, grant_type: "refresh_token", refresh_token: refresh }));
    if (!parsed.success) throw gitHubError("refused", "GitHub answered in an unexpected way when Edu Bot renewed its sign-in.");
    if (!("access_token" in parsed.data)) throw gitHubError("signed-out", "GitHub signed this computer out. Connect again.");
    const replaced = held.token;
    held = secretOf(parsed.data, now());
    keep(held, replaced);
    return held.token;
  }
  const renewOnce = (refresh: string) => renewing ??= renew(refresh).finally(() => { renewing = null; });

  return {
    async current() {
      if (renewing) return renewing;
      return held.renew && now() >= held.renew.expiresAt - RENEW_EARLY_MS ? renewOnce(held.renew.refresh) : held.token;
    },
    async renewed(refused) {
      if (renewing) return renewing;
      if (held.token !== refused) return held.token;
      return held.renew ? renewOnce(held.renew.refresh) : null;
    },
  };
}

export interface GitHubProviderOptions { clientId?: string; hosts?: GitHubHosts; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number; repo?: string }

/** GitHub as the place sync lives: the private repo `edu-bot-sync`, signed in with the device code or a pasted token. */
export function gitHubProvider({ clientId = gitHubClientId(), hosts = GITHUB, fetch: send = fetch, sleep, now = Date.now, repo: repoName = syncRepoName() }: GitHubProviderOptions = {}): SyncProvider {
  return {
    id: "github",
    signIn: clientId ? deviceSignIn({ clientId, hosts, fetch: send, now }) : null,
    async open(secret, device, keep) {
      const token = secret.renew && clientId ? renewingToken(secret, { clientId, hosts, fetch: send, now, keep: keep ?? (() => {}) }) : secret.token;
      const api = gitHubApi({ token, hosts, fetch: send, sleep, now });
      const user = await gitHubUser(api);
      const repo = await openSyncRepo(api, user.login, repoName);
      return { account: { provider: "github", id: String(user.id), label: user.login }, transport: gitHubTransport(api, repo, device) };
    },
  };
}
