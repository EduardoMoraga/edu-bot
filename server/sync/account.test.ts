import { afterEach, expect, it } from "vitest";

import type { AccountSyncConnected, AccountSyncPoll, AccountSyncView } from "../../shared/account-sync.ts";
import { gitHubWorld, type GitHubDevice, type GitHubWorld } from "../testing/sync-github-devices.ts";
import { texts } from "../testing/sync-devices.ts";
import { SYNC_REPO } from "./github.ts";
import { FORMAT_FILE, KEYCHECK_FILE } from "./transport.ts";

let world: GitHubWorld;
afterEach(async () => { await world.close(); });

const LOGIN = "edu";

async function connected(names: string[], options: Record<string, { work?: boolean; pathRoot?: string }> = {}) {
  world = await gitHubWorld();
  world.fake.addUser(LOGIN);
  const devices: GitHubDevice[] = [];
  let phrase = "";
  for (const name of names) {
    const device = await world.device(name, options[name]);
    const signedIn = await device.signIn(LOGIN);
    if (signedIn.phrase) phrase = signedIn.phrase;
    else expect((await device.ok("POST", "/key", { phrase })).status.state).toBe("ok");
    devices.push(device);
  }
  return { devices, phrase };
}

const syncAll = async (devices: GitHubDevice[], rounds = 2) => { for (let round = 0; round < rounds; round++) for (const device of devices) await device.sync(); };

it("signs three computers in with GitHub's device code: the first makes the key, the others enter its phrase", async () => {
  world = await gitHubWorld();
  world.fake.addUser(LOGIN);
  const a = await world.device("A");
  expect((await a.ok("GET", "")).status).toEqual({ state: "off" });

  world.fake.slowDownNext(1);
  const code = await a.ok<{ userCode: string; interval: number }>("POST", "/github/start", {});
  expect(code.interval).toBe(5000);
  const asked = () => world.fake.requests.filter((line) => line === "POST /login/oauth/access_token").length;
  expect(await a.ok<AccountSyncPoll>("POST", "/github/poll", {}), "sooner than GitHub's interval: GitHub is not asked").toEqual({ state: "pending", interval: 5000 });
  expect(asked()).toBe(0);
  world.advance(5000);
  expect(await a.ok<AccountSyncPoll>("POST", "/github/poll", {}), "slow_down adds 5 s").toEqual({ state: "pending", interval: 10_000 });
  world.fake.approve(code.userCode, LOGIN);
  world.advance(5000);
  expect((await a.ok<AccountSyncPoll>("POST", "/github/poll", {})).state).toBe("pending");
  expect(asked()).toBe(1);
  world.advance(5000);
  const first = await a.ok<AccountSyncConnected>("POST", "/github/poll", {});
  expect(first.state).toBe("connected");
  expect(first.phrase).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){13}$/u);
  expect(first.view).toMatchObject({ status: { state: "ok", lastOkAt: null }, login: LOGIN, device: { name: "A" } });
  expect([...world.fake.files(LOGIN, SYNC_REPO).keys()].sort()).toEqual(["README.md", FORMAT_FILE, KEYCHECK_FILE]);
  expect((await a.ok("GET", "")).status.state, "the phrase is shown once").toBe("ok");
  expect(JSON.stringify(await a.ok("GET", ""))).not.toContain(first.phrase);

  const b = await world.device("B");
  const second = await b.signIn(LOGIN);
  expect(second.phrase).toBeUndefined();
  expect(second.view.status).toEqual({ state: "key-needed" });
  expect((await b.call("POST", "/sync-now", {})).status).toBe(409);
  const typo = `${first.phrase!.slice(0, -1)}${first.phrase!.endsWith("7") ? "8" : "7"}`;
  expect((await b.call("POST", "/key", { phrase: typo })).status).toBe(400);
  const other = await world.device("Other");
  world.fake.addUser("someone-else");
  const elsewhere = await other.signIn("someone-else");
  expect((await b.call("POST", "/key", { phrase: elsewhere.phrase })).body).toEqual({ error: "This recovery phrase does not open your synced data." });
  expect((await b.ok("POST", "/key", { phrase: first.phrase!.toLowerCase().replaceAll("-", " ") })).status).toEqual({ state: "ok", lastOkAt: null });

  const c = await world.device("C");
  expect((await c.signIn(LOGIN)).view.status.state).toBe("key-needed");
  await c.ok("POST", "/key", { phrase: first.phrase });

  const bot = a.store.createBot({ name: "Ventas", soul: "Vende con datos.\n" });
  a.store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Hola desde A" });
  await syncAll([a, b, c]);
  for (const device of [b, c]) {
    expect(device.store.bot(bot.id)?.name).toBe("Ventas");
    expect(texts(device, bot.threadId)).toContain("Hola desde A");
  }
  const synced = await c.sync();
  expect(synced.status.state).toBe("ok");
  expect((synced.status as { lastOkAt: number }).lastOkAt).toBeGreaterThan(0);
});

it("runs the sync scenarios over GitHub: chats both ways, offline edits on two computers, a delete, a work computer", async () => {
  const { devices: [a, b, work] } = await connected(["A", "B", "Work"]);
  expect((await work.ok("POST", "/policy", { work: true, chatsFromHere: [] })).policy).toEqual({ work: true, chatsFromHere: [] });
  const bot = a.store.createBot({ name: "Ventas", soul: "Uno.\n" });
  const gone = a.store.createBot({ name: "Temporal", soul: "Se borra.\n" });
  await syncAll([a, b, work]);
  expect(work.store.bot(gone.id)?.name).toBe("Temporal");

  b.store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Desde B" });
  work.store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Desde el trabajo" });
  work.store.patchBot(bot.id, { title: "Editado en el trabajo" });
  await syncAll([b, work, a]);
  expect(texts(a, bot.threadId)).toContain("Desde B");
  expect(texts(a, bot.threadId), "a work computer keeps its chats").not.toContain("Desde el trabajo");
  expect(texts(work, bot.threadId)).toEqual(expect.arrayContaining(["Desde B", "Desde el trabajo"]));
  expect(a.store.bot(bot.id)?.title, "a work computer still sends bot edits").toBe("Editado en el trabajo");

  a.store.patchBot(bot.id, { name: "Ventas A" });
  b.store.patchBot(bot.id, { name: "Ventas B" });
  await b.sync();
  await a.sync();
  await syncAll([b, a, work]);
  const names = (device: GitHubDevice) => device.store.bots.filter((one) => one.name.startsWith("Ventas")).map((one) => one.name).sort();
  expect(names(a), "B synced its edit first, so B keeps it as the copy").toEqual(["Ventas A", "Ventas B (desde B)"]);
  expect(names(b)).toEqual(names(a));
  expect(names(work)).toEqual(names(a));

  b.store.deleteBot(gone.id);
  await syncAll([b, a, work]);
  for (const device of [a, b, work]) expect(device.store.bot(gone.id), device.name).toBeFalsy();
});

it("lands both commits when two computers push at the same moment", async () => {
  const { devices: [a, b] } = await connected(["A", "B"]);
  const commits = world.fake.commits(LOGIN, SYNC_REPO);
  const before = world.fake.requests.length;
  const fromA = a.store.createBot({ name: "De A", soul: "A.\n" });
  const fromB = b.store.createBot({ name: "De B", soul: "B.\n" });
  world.fake.holdBranchMoves(2);
  const [ranA, ranB] = await Promise.all([a.sync(), b.sync()]);
  expect([ranA.status.state, ranB.status.state]).toEqual(["ok", "ok"]);
  expect(world.fake.requests.slice(before).filter((line) => line.startsWith("PATCH ")).length, "one move was refused and tried again").toBe(3);
  expect(world.fake.commits(LOGIN, SYNC_REPO)).toBe(commits + 2);
  await syncAll([a, b], 1);
  expect(a.store.bot(fromB.id)?.name).toBe("De B");
  expect(b.store.bot(fromA.id)?.name).toBe("De A");
});

it("reads another computer's files eight at a time", async () => {
  const { devices: [a, b] } = await connected(["A", "B"]);
  for (let at = 0; at < 20; at++) a.store.createBot({ name: `Bot ${at}`, soul: `Número ${at}.\n` });
  await a.sync();
  world.fake.peakInFlight();
  await b.sync();
  const peak = world.fake.peakInFlight();
  expect(peak, "in parallel").toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);
  expect(b.store.bots.filter((bot) => bot.name.startsWith("Bot ")).length).toBe(20);
});

it("waits out GitHub's rate limit and then syncs", async () => {
  const { devices: [a, b] } = await connected(["A", "B"]);
  const bot = a.store.createBot({ name: "Paciente", soul: "Espera.\n" });
  const waited = world.waits.length;
  world.fake.rateLimit({ times: 1, status: 429, retryAfter: 3 });
  expect((await a.sync()).status.state).toBe("ok");
  world.fake.rateLimit({ times: 1, status: 403, resetIn: 2 });
  expect((await b.sync()).status.state).toBe("ok");
  expect(world.waits.slice(waited)).toEqual([3000, 2000]);
  expect(b.store.bot(bot.id)?.name).toBe("Paciente");

  world.fake.rateLimit({ times: 1, status: 429, retryAfter: 3600 });
  expect((await a.sync()).status, "a long wait is left to the runner").toEqual({ state: "error", message: "GitHub asked Edu Bot to wait before syncing again." });
  expect((await a.sync()).status.state).toBe("ok");
});

it("treats a refused token as signed out and keeps every bot and chat; signing in again needs no phrase", async () => {
  const { devices: [a, b] } = await connected(["A", "B"]);
  const bot = a.store.createBot({ name: "Se queda", soul: "Aquí.\n" });
  a.store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Guardado" });
  await syncAll([a, b], 1);
  world.fake.revoke(b.vault.accountSync()!.token!);
  const after = await b.sync();
  expect(after.status).toEqual({ state: "signed-out" });
  expect(after.login).toBe(LOGIN);
  expect(b.vault.accountSync()?.token).toBeUndefined();
  expect(b.store.bot(bot.id)?.name).toBe("Se queda");
  expect(texts(b, bot.threadId)).toContain("Guardado");
  expect((await b.call("POST", "/sync-now", {})).status).toBe(409);
  const again = await b.signIn(LOGIN);
  expect(again.view.status.state).toBe("ok");
  expect(again.phrase).toBeUndefined();
});

it("shows offline and syncs again once GitHub answers", async () => {
  const { devices: [a] } = await connected(["A"]);
  world.setOffline(true);
  const down = await a.sync();
  expect(down.status.state).toBe("offline");
  world.advance(60_000);
  expect((await a.sync()).status, "still offline since the first failure").toEqual(down.status);
  world.setOffline(false);
  expect((await a.sync()).status.state).toBe("ok");
});

it("connects with a pasted token that can open the repo, and refuses one that cannot or a public repo", async () => {
  world = await gitHubWorld();
  world.fake.addUser(LOGIN);
  const a = await world.device("A");
  const cannot = world.fake.addToken(LOGIN, { repos: [], canCreate: false });
  expect((await a.call("POST", "/token", { token: cannot })).status).toBe(400);
  expect((await a.call("POST", "/token", { token: "github_pat_not-a-real-one" })).body).toEqual({ error: "GitHub did not accept this sign-in." });
  expect(a.vault.accountSync()).toBeNull();

  world.fake.makeRepo(LOGIN, SYNC_REPO);
  const pasted = await a.ok<AccountSyncConnected>("POST", "/token", { token: world.fake.addToken(LOGIN, { repos: [SYNC_REPO], canCreate: false }) });
  expect(pasted.phrase).toBeTruthy();
  expect(pasted.view.status.state).toBe("ok");

  world.fake.addUser("public-person");
  world.fake.makeRepo("public-person", SYNC_REPO, { private: false });
  const b = await world.device("B");
  const refused = await b.call("POST", "/token", { token: world.fake.addToken("public-person") });
  expect(refused).toEqual({ status: 400, body: { error: `The GitHub repo ${SYNC_REPO} is public. Make it private on GitHub, then connect again.` } });
  expect(world.fake.files("public-person", SYNC_REPO).has(KEYCHECK_FILE)).toBe(false);
});

it("disconnects without touching local data, says so when device sign-in is not set up, and answers only the owner", async () => {
  const { devices: [a] } = await connected(["A"]);
  const bot = a.store.createBot({ name: "Local", soul: "Se queda.\n" });
  await a.sync();
  const off = await a.ok("POST", "/disconnect", {});
  expect(off).toMatchObject({ status: { state: "off" }, login: null });
  expect(a.vault.accountSync()?.token).toBeUndefined();
  expect(a.store.bot(bot.id)?.name).toBe("Local");
  expect((await a.call("POST", "/sync-now", {})).status).toBe(409);
  expect((await a.signIn(LOGIN)).phrase, "the kept key still opens the repo").toBeUndefined();

  const guest = await world.device("Guest", { auth: { kind: "loopback", scopes: ["client"], trust: "service" } });
  expect((await guest.call("GET", "")).status).toBe(403);
  const session = await world.device("Paired", { auth: { kind: "session", via: "bearer", scopes: ["client"], session: {} as never } });
  expect((await session.call<AccountSyncView>("GET", "")).status).toBe(403);
});

it("tells the person in one line that device sign-in is not set up yet", async () => {
  world = await gitHubWorld();
  const a = await world.device("A");
  const account = a.createAccountSync({ dataDir: a.data, local: { store: a.store, routines: a.routines }, vault: a.vault, clientId: "" });
  expect(account.view().deviceSignIn).toBe(false);
  await expect(account.startSignIn()).rejects.toThrow("Sign-in with GitHub is not set up in this Edu Bot yet: paste a GitHub token instead.");
  account.close();
});
