import { afterEach, expect, it } from "vitest";

import { localOnlyFetch, startFakeGitHubSync, type FakeGitHubSync } from "../testing/fake-github-sync.ts";
import { gitHubApi, gitHubTransport, openSyncRepo, SYNC_REPO } from "./github.ts";
import { FORMAT_FILE, KEYCHECK_FILE, layout, TransportRefused } from "./transport.ts";

let fake: FakeGitHubSync;
afterEach(async () => { await fake.close(); });

async function transportFor(device: string) {
  const api = gitHubApi({ token: fake.addToken("edu"), hosts: fake.hosts, fetch: localOnlyFetch(), sleep: async () => {} });
  return gitHubTransport(api, await openSyncRepo(api, "edu"), device);
}

const bytes = (text: string) => Buffer.from(text);

it("writes only this computer's folder, and the root files only while the repo has none", async () => {
  fake = await startFakeGitHubSync();
  fake.addUser("edu");
  const mine = await transportFor("mine");
  await mine.writeOwn([{ path: FORMAT_FILE, bytes: bytes("{}") }, { path: KEYCHECK_FILE, bytes: bytes("check") }, { path: layout.manifest("mine"), bytes: bytes("m") }]);
  const commits = fake.commits("edu", SYNC_REPO);
  const other = await transportFor("other");
  await expect(other.writeOwn([{ path: layout.manifest("mine"), bytes: bytes("taken") }])).rejects.toThrow(TransportRefused);
  await expect(other.writeOwn([{ path: KEYCHECK_FILE, bytes: bytes("mine now") }, { path: layout.manifest("other"), bytes: bytes("o") }])).rejects.toThrow(TransportRefused);
  expect(fake.commits("edu", SYNC_REPO), "nothing landed").toBe(commits);
  expect(Buffer.from((await other.read(KEYCHECK_FILE))!).toString()).toBe("check");
  expect(await other.list()).toEqual(["README.md", layout.manifest("mine"), FORMAT_FILE, KEYCHECK_FILE].sort());
});

it("uploads at most eight files at a time, and reads each blob once", async () => {
  fake = await startFakeGitHubSync();
  fake.addUser("edu");
  const mine = await transportFor("mine");
  const files = Array.from({ length: 30 }, (_, at) => ({ path: layout.record("mine", `bot:${at}`), bytes: bytes(`record ${at}`) }));
  fake.peakInFlight();
  await mine.writeOwn(files);
  const peak = fake.peakInFlight();
  expect(peak, "in parallel").toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);
  const reader = await transportFor("reader");
  await reader.list();
  const read = await Promise.all(files.map((file) => reader.read(file.path)));
  expect(read.map((one) => Buffer.from(one!).toString())).toEqual(files.map((file) => Buffer.from(file.bytes).toString()));
  const blobReads = () => fake.requests.filter((line) => line.startsWith("GET") && line.includes("/git/blobs/")).length;
  const before = blobReads();
  await reader.read(files[0]!.path);
  expect(blobReads(), "a blob read once is not read again").toBe(before);
});
