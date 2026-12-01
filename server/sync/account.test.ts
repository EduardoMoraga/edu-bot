import { afterEach, describe, expect, it } from "vitest";

import type { AccountSyncConnected, AccountSyncPoll, AccountSyncProvider, AccountSyncView } from "../../shared/account-sync.ts";
import { accountWorld, type AccountDevice, type AccountWorld } from "../testing/sync-account-devices.ts";
import { texts } from "../testing/sync-devices.ts";
import { SYNC_REPO } from "./github.ts";
import { FORMAT_FILE, KEYCHECK_FILE } from "./transport.ts";

let world: AccountWorld;
afterEach(async () => { await world.close(); });

const LOGIN = "edu";
const EMAIL = "edu@gmail.test";

async function connected(names: string[], options: Record<string, { work?: boolean; pathRoot?: string }> = {}, provider: AccountSyncProvider = "github") {
  world = await accountWorld();
  world.fake.addUser(LOGIN);
  world.google.addUser(EMAIL);
  const devices: AccountDevice[] = [];
  let phrase = "";
  for (const name of names) {
    const device = await world.device(name, options[name]);
    const signedIn = provider === "github" ? await device.signIn(LOGIN) : await device.signInWithGoogle(EMAIL);
    if (signedIn.phrase) phrase = signedIn.phrase;
    else expect((await device.ok("POST", "/key", { phrase })).status.state).toBe("ok");
    devices.push(device);
  }
  return { devices, phrase };
}

const syncAll = async (devices: AccountDevice[], rounds = 2) => { for (let round = 0; round < rounds; round++) for (const device of devices) await device.sync(); };

it("signs three computers in with GitHub's device code: the first makes the key, the others enter its phrase", async () => {
  world = await accountWorld();
  world.fake.addUser(LOGIN);
  const a = await world.device("A");
  expect((await a.ok("GET", "")).status).toEqual({ state: "off" });

  world.fake.slowDownNext(1);
  const code = await a.ok<{ userCode: string; interval: number }>("POST", "/signin/start", { provider: "github" });
  expect(code.interval).toBe(5000);
  const asked = () => world.fake.requests.filter((line) => line === "POST /login/oauth/access_token").length;
  expect(await a.ok<AccountSyncPoll>("POST", "/signin/poll", {}), "sooner than GitHub's interval: GitHub is not asked").toEqual({ state: "pending", interval: 5000 });
  expect(asked()).toBe(0);
  world.advance(5000);
  expect(await a.ok<AccountSyncPoll>("POST", "/signin/poll", {}), "slow_down adds 5 s").toEqual({ state: "pending", interval: 10_000 });
  world.fake.approve(code.userCode, LOGIN);
  world.advance(5000);
  expect((await a.ok<AccountSyncPoll>("POST", "/signin/poll", {})).state).toBe("pending");
  expect(asked()).toBe(1);
  world.advance(5000);
  const first = await a.ok<AccountSyncConnected>("POST", "/signin/poll", {});
  expect(first.state).toBe("connected");
  expect(first.phrase).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){13}$/u);
  expect(first.view).toMatchObject({ status: { state: "ok", lastOkAt: null }, account: { provider: "github", label: LOGIN }, device: { name: "A" } });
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
  expect((await b.call("POST", "/key", { phrase: elsewhere.phrase })).body).toEqual({ error: "This recovery phrase does not open your synced data.", code: "phrase-wrong" });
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

describe.each(["github", "google"] as const)("over %s", (provider) => {
  it("runs the sync scenarios: chats both ways, offline edits on two computers, a delete, a work computer", async () => {
    const { devices: [a, b, work] } = await connected(["A", "B", "Work"], {}, provider);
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
    const names = (device: AccountDevice) => device.store.bots.filter((one) => one.name.startsWith("Ventas")).map((one) => one.name).sort();
    expect(names(a), "B synced its edit first, so B keeps it as the copy").toEqual(["Ventas A", "Ventas B (desde B)"]);
    expect(names(b)).toEqual(names(a));
    expect(names(work)).toEqual(names(a));

    b.store.deleteBot(gone.id);
    await syncAll([b, a, work]);
    for (const device of [a, b, work]) expect(device.store.bot(gone.id), device.name).toBeFalsy();
  });

  it("runs a routine on the computer the person picks, and a manual run on the computer where they asked", async () => {
    const { devices: [a, b] } = await connected(["A", "B"], {}, provider);
    const bot = a.store.createBot({ name: "Rutinas" });
    const routine = a.routines.create({ name: "Resumen", prompt: "Resume.", botId: bot.id, enabled: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: world.now() + 60_000 } });
    await syncAll([a, b], 1);
    expect(b.routines.listRoutines()).toEqual([expect.objectContaining({ id: routine.id, runsOn: a.device.id })]);

    expect((await b.call("POST", "/routine", { routineId: routine.id, runsOn: "not-a-computer" })).body).toMatchObject({ code: "unknown-device" });
    expect((await b.call("POST", "/routine", { routineId: "missing", runsOn: b.device.id })).body).toMatchObject({ code: "unknown-routine" });
    await b.ok("POST", "/routine", { routineId: routine.id, runsOn: b.device.id });
    await syncAll([b, a], 1);
    expect(a.routines.listRoutines()).toEqual([expect.objectContaining({ id: routine.id, runsOn: b.device.id })]);

    world.advance(2 * 60_000);
    for (const device of [a, b]) await device.routines.tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(a.started, "placed on B, it does not fire on A").toEqual([]);
    expect(b.started).toEqual([bot.id]);

    a.routines.runNow(routine.id);
    await new Promise((resolve) => setImmediate(resolve));
    await a.routines.tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(a.started, "a person's run now runs here, wherever the routine runs").toEqual([bot.id]);
  });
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
  expect((await a.sync()).status, "a long wait is left to the runner").toEqual({ state: "error", code: "rate-limited", message: "GitHub asked Edu Bot to wait before syncing again." });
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
  expect(after.account).toEqual({ provider: "github", label: LOGIN });
  expect(b.vault.accountSync()?.token).toBeUndefined();
  expect(b.store.bot(bot.id)?.name).toBe("Se queda");
  expect(texts(b, bot.threadId)).toContain("Guardado");
  expect((await b.call("POST", "/sync-now", {})).status).toBe(409);
  const again = await b.signIn(LOGIN);
  expect(again.view.status.state).toBe("ok");
  expect(again.phrase).toBeUndefined();
});

it("renews a GitHub sign-in that expires before it does, keeps the new pair in the Vault, and signs out once GitHub refuses the renewal", async () => {
  world = await accountWorld();
  world.fake.addUser(LOGIN);
  world.fake.expireTokens(8 * 3600_000);
  const a = await world.device("A");
  await a.signIn(LOGIN);
  const first = a.vault.accountSync()!;
  expect(first.renew, "the refresh token is kept").toMatchObject({ expiresAt: world.now() + 8 * 3600_000 });
  expect(JSON.stringify(await a.ok("GET", ""))).not.toContain(first.renew!.refresh);
  a.store.createBot({ name: "Renovado", soul: "Sigue.\n" });

  world.advance(8 * 3600_000 - 4 * 60_000);
  expect((await a.sync()).status.state, "renewed five minutes early").toBe("ok");
  expect(world.fake.renewals()).toBe(1);
  const second = a.vault.accountSync()!;
  expect(second.token).not.toBe(first.token);
  expect(second.renew!.refresh).not.toBe(first.renew!.refresh);
  expect(second.renew!.expiresAt).toBe(world.now() + 8 * 3600_000);
  expect(a.vault.secretValues()).toEqual(expect.arrayContaining([second.token, second.renew!.refresh]));
  expect([...world.fake.files(LOGIN, SYNC_REPO).keys()].some((path) => path.includes("/records/")), "the bot synced").toBe(true);

  world.fake.expireNow(second.token!);
  a.store.createBot({ name: "Otro", soul: "Nuevo.\n" });
  expect((await a.sync()).status.state, "a token GitHub refused is renewed once and the call tried again").toBe("ok");
  expect(world.fake.renewals()).toBe(2);
  expect(a.vault.accountSync()!.token).not.toBe(second.token);

  const b = await world.device("B");
  b.vault.setAccountSync({ ...a.vault.accountSync()!, renew: { refresh: "ghr_not-one-github-gave", expiresAt: world.now() - 1 } });
  expect((await b.sync()).status, "a renewal GitHub refuses signs this computer out").toEqual({ state: "signed-out" });
  expect(b.vault.accountSync()?.token).toBeUndefined();
  expect(b.vault.accountSync()?.renew).toBeUndefined();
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
  world = await accountWorld();
  world.fake.addUser(LOGIN);
  const a = await world.device("A");
  const cannot = world.fake.addToken(LOGIN, { repos: [], canCreate: false });
  expect((await a.call("POST", "/token", { token: cannot })).status).toBe(400);
  expect((await a.call("POST", "/token", { token: "github_pat_not-a-real-one" })).body).toEqual({ error: "GitHub did not accept this sign-in.", code: "token-refused" });
  expect(a.vault.accountSync()).toBeNull();

  world.fake.makeRepo(LOGIN, SYNC_REPO);
  const pasted = await a.ok<AccountSyncConnected>("POST", "/token", { token: world.fake.addToken(LOGIN, { repos: [SYNC_REPO], canCreate: false }) });
  expect(pasted.phrase).toBeTruthy();
  expect(pasted.view.status.state).toBe("ok");

  world.fake.addUser("public-person");
  world.fake.makeRepo("public-person", SYNC_REPO, { private: false });
  const b = await world.device("B");
  const refused = await b.call("POST", "/token", { token: world.fake.addToken("public-person") });
  expect(refused).toEqual({ status: 400, body: { error: `The GitHub repo ${SYNC_REPO} is public. Make it private on GitHub, then connect again.`, code: "repo-public" } });
  expect(world.fake.files("public-person", SYNC_REPO).has(KEYCHECK_FILE)).toBe(false);
});

it("disconnects without touching local data, says so when device sign-in is not set up, and answers only the owner", async () => {
  const { devices: [a] } = await connected(["A"]);
  const bot = a.store.createBot({ name: "Local", soul: "Se queda.\n" });
  await a.sync();
  const off = await a.ok("POST", "/disconnect", {});
  expect(off).toMatchObject({ status: { state: "off" }, account: null });
  expect(a.vault.accountSync()?.token).toBeUndefined();
  expect(a.store.bot(bot.id)?.name).toBe("Local");
  expect((await a.call("POST", "/sync-now", {})).status).toBe(409);
  expect((await a.signIn(LOGIN)).phrase, "the kept key still opens the repo").toBeUndefined();

  const guest = await world.device("Guest", { auth: { kind: "loopback", scopes: ["client"], trust: "service" } });
  expect((await guest.call("GET", "")).status).toBe(403);
  const session = await world.device("Paired", { auth: { kind: "session", via: "bearer", scopes: ["client"], session: {} as never } });
  expect((await session.call<AccountSyncView>("GET", "")).status).toBe(403);
});

it("tells the person in one line which sign-in is not set up yet: GitHub without a client id, Google without its secret", async () => {
  world = await accountWorld();
  const a = await world.device("A");
  const account = a.createAccountSync({ dataDir: a.data, local: { store: a.store, routines: a.routines }, vault: a.vault, github: { clientId: "" }, google: { clientId: "edu-bot.apps.googleusercontent.com", clientSecret: "" } });
  expect(account.view().providers).toEqual({ google: false, github: false });
  await expect(account.startSignIn("github")).rejects.toMatchObject({ code: "not-set-up", message: "Sign-in with GitHub is not set up in this Edu Bot yet: paste a GitHub token instead." });
  await expect(account.startSignIn("google")).rejects.toMatchObject({ code: "not-set-up", message: "Sign-in with Google is not set up in this Edu Bot yet." });
  account.close();
  expect((await a.ok("GET", "")).providers, "both set up").toEqual({ google: true, github: true });
});

it("starts clean with a different GitHub account: the old sync state and key go, the computer and its data stay", async () => {
  const { devices: [a, b] } = await connected(["A", "B"]);
  const bot = a.store.createBot({ name: "Mío", soul: "De A.\n" });
  a.store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Antes del cambio" });
  await syncAll([a, b], 1);
  const device = a.device.id;
  await a.ok("POST", "/disconnect", {});

  world.fake.addUser("otra-cuenta");
  const fresh = await a.signIn("otra-cuenta");
  expect(fresh.phrase, "a new account makes a new key").toBeTruthy();
  expect(fresh.view.device?.id, "the computer keeps its id").toBe(device);
  expect(fresh.view.devices, "the old account's computers are forgotten").toEqual([]);
  expect(a.store.bot(bot.id)?.name).toBe("Mío");
  await a.sync();
  const other = await world.device("Nuevo");
  await other.signIn("otra-cuenta");
  await other.ok("POST", "/key", { phrase: fresh.phrase });
  await other.sync();
  expect(other.store.bot(bot.id)?.name, "the first sync sends everything to the new account").toBe("Mío");
  expect(texts(other, bot.threadId)).toContain("Antes del cambio");
});

it("lists the other computers by name, and shows and dismisses the (desde X) notices", async () => {
  const { devices: [a, b] } = await connected(["A", "B"]);
  const bot = a.store.createBot({ name: "Ventas", soul: "Uno.\n" });
  await syncAll([a, b]);
  expect((await a.ok("GET", "")).devices, "each with the environment id its descriptor says").toEqual([{ id: b.device.id, name: "B", environmentId: "env-b" }]);
  expect((await b.ok("GET", "")).devices).toEqual([{ id: a.device.id, name: "A", environmentId: "env-a" }]);

  a.store.patchBot(bot.id, { name: "Ventas A" });
  b.store.patchBot(bot.id, { name: "Ventas B" });
  await b.sync();
  await a.sync();
  await syncAll([b, a]);
  const shown = (await b.ok("GET", "")).notices.length ? b : a;
  const [notice] = (await shown.ok("GET", "")).notices;
  expect(notice).toEqual({ id: expect.any(String), name: expect.stringMatching(/^Ventas/u), device: shown.name, at: expect.any(Number) });
  expect((await shown.ok("POST", "/notices/dismiss", { id: notice!.id })).notices).toEqual([]);
});
