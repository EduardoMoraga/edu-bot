import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";

import { MemorySpace, type SyncTransport } from "../sync/transport.ts";
import { newSyncKey, type SyncKey } from "../sync/seal.ts";

export async function syncDevice(space: MemorySpace, key: SyncKey, name: string, options: { pathRoot?: string; work?: boolean; now?: () => number } = {}) {
  const home = mkdtempSync(join(tmpdir(), `omb-sync-${name.toLowerCase()}-`));
  vi.resetModules();
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  const config = await import("../config.ts");
  const { Store } = await import("../store.ts");
  const { RoutineManager } = await import("../routines.ts");
  const sync = await import("../sync/sync.ts");
  const { SyncFolder } = await import("../sync/state.ts");
  const skills = await import("../skills.ts");
  const library = await import("../skill-library.ts");
  const workspace = await import("../workspace.ts");
  const messageDb = await import("../message-db.ts");
  const data = config.DATA_DIR;
  mkdirSync(data, { recursive: true });
  const folder = new SyncFolder(data);
  const device = folder.device(name);
  if (options.work) folder.setPolicy({ work: true, chatsFromHere: [] });
  const store = new Store(() => ({ instanceId: "claude", model: "default-model" }));
  const started: string[] = [];
  const routines = new RoutineManager({
    file: join(data, "routines.json"),
    now: options.now,
    botState: (id) => store.bot(id) ? "ready" : "missing",
    createTask: (botId, title) => { const task = store.createTask(botId, title); return task ? { threadId: task.threadId } : null; },
    startTurn: async (botId) => { started.push(botId); },
  });
  const transport = space.transport(device.id);
  return {
    name, home, data, device, folder, store, routines, started, skills, library, workspace, transport,
    sync: (extra: { key?: SyncKey; transport?: SyncTransport } = {}) =>
      sync.syncOnce({ store, routines, transport: extra.transport ?? transport, key: extra.key ?? key, pathRoot: options.pathRoot }),
    close() {
      routines.close();
      messageDb.closeMessageDb();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

export type SyncDevice = Awaited<ReturnType<typeof syncDevice>>;

export function syncSpace() {
  const space = new MemorySpace();
  const key = newSyncKey();
  const devices: SyncDevice[] = [];
  return {
    space, key,
    async device(name: string, options?: Parameters<typeof syncDevice>[3]) {
      const made = await syncDevice(space, key, name, options);
      devices.push(made);
      return made;
    },
    close() {
      for (const device of devices.splice(0)) device.close();
      vi.unstubAllEnvs();
    },
  };
}

export const skillMd = (name: string, body: string) => `---\nname: ${name}\ndescription: ${body.slice(0, 60)}\n---\n\n${body}\n`;
export const texts = (device: SyncDevice, threadId: string) => device.store.messagesFor(threadId).filter((row) => row.kind === "text").map((row) => row.text);
