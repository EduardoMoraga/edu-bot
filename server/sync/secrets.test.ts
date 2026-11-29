import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { syncSpace, type SyncDevice } from "../testing/sync-devices.ts";
import { tailnetStatus, tailnetWhois } from "../testing/fake-tailscale.ts";
import type { AccountSyncConnected } from "../../shared/account-sync.ts";
import { FAKE_GOOGLE_CLIENT } from "../testing/fake-google.ts";
import { accountWorld, type AccountWorld } from "../testing/sync-account-devices.ts";
import { tailnetCallerTrusted } from "../tailnet-trust.ts";
import { VaultStore } from "../vault-store.ts";
import { parseRecoveryPhrase } from "./phrase.ts";
import { open } from "./seal.ts";
import { FORMAT_FILE } from "./transport.ts";

let world: ReturnType<typeof syncSpace> | null = null;
let github: AccountWorld | null = null;
afterEach(async () => {
  world?.close();
  await github?.close();
  world = github = null;
});

const fake = (where: string) => `sk-test-NEVER-SYNC-${where}-${randomBytes(6).toString("hex")}`;
const json = (path: string, value: unknown) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, JSON.stringify(value)); };

function filesUnder(root: string): Buffer[] {
  const out: Buffer[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) out.push(readFileSync(join(entry.parentPath, entry.name)));
  }
  return out;
}

function seed(device: SyncDevice, botId: string): Record<string, string> {
  const secrets = {
    config: fake("config"), composio: fake("composio"), provider: fake("provider"), vault: fake("vault"), folder: fake("edubot-secrets"),
    mcpEnv: fake("mcp-env"), mcpHeader: fake("mcp-header"), oauth: fake("mcp-oauth"), providerFile: fake("provider-file"), cwd: fake("cwd"), vps: fake("vps"),
  };
  json(join(device.data, "config.json"), {
    anthropicApiKey: secrets.config, composio: { apiKey: secrets.composio }, opencodeGo: { apiKey: secrets.provider, providerKeys: { OPENROUTER_API_KEY: secrets.provider } },
    mcpServers: { crm: { type: "http", url: "https://mcp.example.com", headers: { Authorization: `Bearer ${secrets.mcpHeader}` }, env: { CRM_TOKEN: secrets.mcpEnv } } },
  });
  json(join(device.data, "mcp.json"), { crm: { headers: { Authorization: `Bearer ${secrets.mcpHeader}` }, env: { CRM_TOKEN: secrets.mcpEnv } } });
  json(join(device.data, "mcp-oauth.json"), { crm: { url: "https://mcp.example.com", accessToken: secrets.oauth, refreshToken: secrets.oauth } });
  json(join(device.data, "providers", "openai.json"), { apiKey: secrets.providerFile });
  new VaultStore({ dataDir: device.data }).saveSecret({ name: "GITHUB_TOKEN", value: secrets.vault, source: "settings", bots: "all" });
  json(join(device.data, "workspaces", botId, ".edubot-secrets", "token.json"), { token: secrets.folder });
  device.store.patchBot(botId, { cwd: `/home/edu/${secrets.cwd}`, vpsAlias: secrets.vps });
  return secrets;
}

it("never writes a key, token or saved login to the shared space or another device, sealed or not", async () => {
  world = syncSpace();
  const a = await world.device("A");
  const b = await world.device("B");
  const bot = a.store.createBot({ name: "Con llaves", soul: "Marca visible SOUL-MARK.\n" });
  const secrets = seed(a, bot.id);
  expect(readFileSync(join(a.data, "config.json"), "utf8")).toContain(secrets.config);
  a.store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Hola con MESSAGE-MARK." });

  for (const device of [a, b, a, b]) await device.sync();

  const shared = [...world!.space.files].flatMap(([path, bytes]) => [Buffer.from(bytes), ...(path === FORMAT_FILE ? [] : [open(world!.key, path, bytes)])]);
  const written = [...shared, ...filesUnder(join(a.data, "account-sync")), ...filesUnder(b.data)].map((bytes) => bytes.toString("latin1"));
  const everything = written.join("\n");
  expect(b.store.bot(bot.id)?.soul).toContain("SOUL-MARK");
  expect(everything).toContain("SOUL-MARK");
  expect(everything).toContain("MESSAGE-MARK");
  for (const [where, value] of Object.entries(secrets)) expect(everything.includes(value), `${where} reached a synced byte`).toBe(false);
  expect(everything).not.toContain("NEVER-SYNC");
});

it("never puts the GitHub token or the sync key in a response, a log line, config.json or any written byte", async () => {
  github = await accountWorld();
  github.fake.addUser("edu");
  const a = await github.device("A");
  const b = await github.device("B");
  const first = await a.signIn("edu");
  const phraseAnswers = github.responses.filter((body) => body.includes(first.phrase!)).length;
  await b.signIn("edu");
  await b.ok("POST", "/key", { phrase: first.phrase });
  const bot = a.store.createBot({ name: "Con cuenta", soul: "SOUL-MARK.\n" });
  a.store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "MESSAGE-MARK" });
  for (const device of [a, b, a, b]) await device.sync();
  github.fake.revoke(b.vault.accountSync()!.token!);
  await b.sync();
  await a.ok("POST", "/disconnect", {});
  for (const device of [a, b]) await device.ok("GET", "");

  const key = parseRecoveryPhrase(first.phrase!);
  const forms = (value: Buffer) => [value.toString("hex"), value.toString("base64"), value.toString("base64url"), value.toString("latin1")];
  const secrets: Record<string, string> = Object.fromEntries([
    ...forms(key).map((form, at) => [`sync key form ${at}`, form] as const),
    ["recovery phrase", first.phrase!], ["recovery phrase, bare", first.phrase!.replaceAll("-", "")],
    ...github.fake.tokensIssued().map((token, at) => [`GitHub token ${at}`, token] as const),
  ]);
  expect(Object.keys(secrets).filter((name) => name.startsWith("GitHub token"))).toHaveLength(2);

  const sealed = github.fake.blobs();
  const opened = [...github.fake.files("edu", "edu-bot-sync")].flatMap(([path, bytes]) => (path.startsWith("devices/") || path === "keycheck" ? [open(key, path, bytes)] : []));
  const written = [...sealed, ...opened, ...filesUnder(a.data), ...filesUnder(b.data)].map((bytes) => bytes.toString("latin1"));
  expect(opened.map((bytes) => bytes.toString("latin1")).join("\n")).toContain("SOUL-MARK");
  const answers = github.responses.filter((body) => !body.includes(first.phrase!));
  expect(github.responses.length - answers.length, "the phrase is in the one answer that made the key").toBe(phraseAnswers);
  expect(phraseAnswers).toBe(1);
  const places: Record<string, string> = {
    "a written byte": written.join("\n"), "a response": answers.join("\n"), "a log line": github.logs.join("\n"),
    "config.json": [a, b].map((device) => { try { return readFileSync(join(device.data, "config.json"), "utf8"); } catch { return ""; } }).join("\n"),
  };
  for (const [where, text] of Object.entries(places)) {
    for (const [name, value] of Object.entries(secrets)) expect(text.includes(value), `${name} reached ${where}`).toBe(false);
  }
  const phraseAnswer = github.responses.find((body) => body.includes(first.phrase!))!;
  for (const [name, value] of Object.entries(secrets)) if (!name.startsWith("recovery phrase")) expect(phraseAnswer.includes(value), `${name} is in the phrase's answer`).toBe(false);
});

it("never puts Google's refresh token, an access token or the client secret in a response, a log line, config.json, a notice or any written byte", async () => {
  github = await accountWorld();
  const email = "edu@gmail.test";
  github.google.addUser(email);
  const a = await github.device("A");
  const b = await github.device("B");
  const started = await a.startGoogle();
  const pages = [(await a.browser(started, email)).text];
  const first = await a.ok<AccountSyncConnected>("POST", "/signin/poll", {});
  const pageB = await b.startGoogle();
  pages.push((await b.browser(pageB, email)).text);
  await b.ok("POST", "/signin/poll", {});
  await b.ok("POST", "/key", { phrase: first.phrase });
  const bot = a.store.createBot({ name: "Con Google", soul: "SOUL-MARK.\n" });
  a.store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "MESSAGE-MARK" });
  for (const device of [a, b, a, b]) await device.sync();
  a.store.patchBot(bot.id, { name: "Con Google A" });
  b.store.patchBot(bot.id, { name: "Con Google B" });
  for (const device of [b, a, b, a]) await device.sync();
  github.google.expireAccessTokens();
  await a.sync();
  github.google.revoke(b.vault.accountSync()!.token!);
  github.google.expireAccessTokens();
  expect((await b.sync()).status.state).toBe("signed-out");
  await a.ok("POST", "/disconnect", {});
  for (const device of [a, b]) await device.ok("GET", "");

  const issued = github.google.tokensIssued();
  const secrets: Record<string, string> = Object.fromEntries([
    ...issued.map((token, at) => [`${token.startsWith("1//") ? "refresh" : "access"} token ${at}`, token] as const),
    ["client secret", FAKE_GOOGLE_CLIENT.secret],
  ]);
  expect(issued.filter((token) => token.startsWith("1//"))).toHaveLength(2);
  expect(issued.filter((token) => token.startsWith("ya29.")), "two sign-ins and one refresh").toHaveLength(3);

  const key = parseRecoveryPhrase(first.phrase!);
  const drive = github.google.files(email);
  const opened = drive.flatMap((file) => (file.name.startsWith("devices/") && !file.name.endsWith("/HEAD")) || file.name === "keycheck" ? [open(key, file.name, file.bytes)] : []);
  expect(opened.map((bytes) => bytes.toString("latin1")).join("\n")).toContain("SOUL-MARK");
  const written = [...drive.map((file) => file.bytes), ...opened, ...filesUnder(a.data), ...filesUnder(b.data)].map((bytes) => bytes.toString("latin1"));
  expect(written.join("\n"), "a (desde X) notice was written").toContain("(desde");
  const places: Record<string, string> = {
    "a written byte": written.join("\n"), "a response": [...github.responses, ...pages].join("\n"), "a log line": github.logs.join("\n"),
    "config.json": [a, b].map((device) => { try { return readFileSync(join(device.data, "config.json"), "utf8"); } catch { return ""; } }).join("\n"),
  };
  for (const [where, text] of Object.entries(places)) {
    for (const [name, value] of Object.entries(secrets)) expect(text.includes(value), `${name} reached ${where}`).toBe(false);
  }
});

it("never puts the sync key handed over Tailscale in a response other than its sealed blob, a log line, config.json, a notice or any written byte", async () => {
  github = await accountWorld();
  github.fake.addUser("edu");
  const address = "100.100.2.2";
  const a = await github.device("A", { caller: () => tailnetCallerTrusted(JSON.stringify(tailnetStatus()), JSON.stringify(tailnetWhois({ address })), address) });
  const first = await a.signIn("edu");
  const b = await github.device("B", { tailnetPeers: async () => [{ id: "a.tail1234.ts.net", name: "A", address: a.origin }] });
  await b.signIn("edu");
  const from = github.responses.length;
  await b.ok("POST", "/handoff/ask", { computer: "a.tail1234.ts.net" });
  const [ask] = (await a.ok("GET", "")).keyAsks;
  await a.ok("POST", "/handoff/answer", { id: ask!.id, give: true });
  const peerAnswers: string[] = [];
  const peerFetch = globalThis.fetch;
  const collected = await peerFetch(`${a.origin}/api/account-sync-peer/collect`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: ask!.id }) });
  peerAnswers.push(await collected.text());
  expect(JSON.parse(peerAnswers[0]!), "collected once").toEqual({ state: "given", sealed: expect.any(Object) });
  expect((await b.call("POST", "/handoff/check", {})).body, "the asker only gets what was not collected yet").toMatchObject({ state: "expired" });
  await b.ok("POST", "/key", { phrase: first.phrase });
  for (const device of [a, b, a]) await device.sync();

  const key = parseRecoveryPhrase(first.phrase!);
  const forms = [key.toString("hex"), key.toString("base64"), key.toString("base64url"), key.toString("latin1"), first.phrase!, first.phrase!.replaceAll("-", "")];
  const places: Record<string, string> = {
    "a response": [...github.responses.slice(from), ...peerAnswers].join("\n"), "a log line": github.logs.join("\n"),
    "a written byte": [...filesUnder(a.data), ...filesUnder(b.data)].map((bytes) => bytes.toString("latin1")).join("\n"),
    "config.json": [a, b].map((device) => { try { return readFileSync(join(device.data, "config.json"), "utf8"); } catch { return ""; } }).join("\n"),
  };
  for (const [where, text] of Object.entries(places)) for (const form of forms) expect(text.includes(form), `the key reached ${where}`).toBe(false);
});
