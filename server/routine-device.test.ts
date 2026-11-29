import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { runsHere } from "./routine-device.ts";
import { ACCOUNT_SYNC_DIR } from "./sync/state.ts";

const made: string[] = [];
const dataDir = (device?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-device-"));
  made.push(dir);
  if (device) {
    mkdirSync(join(dir, ACCOUNT_SYNC_DIR));
    writeFileSync(join(dir, ACCOUNT_SYNC_DIR, "device.json"), JSON.stringify({ id: device, name: "Mac mini" }));
  }
  return dir;
};

afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("runsHere", () => {
  it("runs a routine that names no device", () => {
    expect(runsHere({}, dataDir("mac-mini"))).toBe(true);
  });

  it("runs a routine only on the sync device it names", () => {
    expect(runsHere({ runsOn: "mac-mini" }, dataDir("mac-mini"))).toBe(true);
    expect(runsHere({ runsOn: "macbook" }, dataDir("mac-mini"))).toBe(false);
  });

  it("runs every routine in a data folder where sync was never set up, as after restoring a backup elsewhere", () => {
    expect(runsHere({ runsOn: "macbook" }, dataDir())).toBe(true);
  });
});
