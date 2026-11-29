import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { syncSpace, type SyncDevice } from "../testing/sync-devices.ts";
import { VaultStore } from "../vault-store.ts";
import { open } from "./seal.ts";
import { FORMAT_FILE } from "./transport.ts";

let world: ReturnType<typeof syncSpace>;
afterEach(() => world.close());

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

  const shared = [...world.space.files].flatMap(([path, bytes]) => [Buffer.from(bytes), ...(path === FORMAT_FILE ? [] : [open(world.key, path, bytes)])]);
  const written = [...shared, ...filesUnder(join(a.data, "account-sync")), ...filesUnder(b.data)].map((bytes) => bytes.toString("latin1"));
  const everything = written.join("\n");
  expect(b.store.bot(bot.id)?.soul).toContain("SOUL-MARK");
  expect(everything).toContain("SOUL-MARK");
  expect(everything).toContain("MESSAGE-MARK");
  for (const [where, value] of Object.entries(secrets)) expect(everything.includes(value), `${where} reached a synced byte`).toBe(false);
  expect(everything).not.toContain("NEVER-SYNC");
});
