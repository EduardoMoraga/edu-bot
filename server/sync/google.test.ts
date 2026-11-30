import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { afterEach, expect, it } from "vitest";

import type { AccountSyncConnected, AccountSyncPoll, AccountSyncSignIn } from "../../shared/account-sync.ts";
import { FAKE_GOOGLE_CLIENT } from "../testing/fake-google.ts";
import { accountWorld, type AccountDevice, type AccountWorld } from "../testing/sync-account-devices.ts";
import { texts } from "../testing/sync-devices.ts";
import { FORMAT_FILE, KEYCHECK_FILE } from "./transport.ts";

let world: AccountWorld;
afterEach(async () => { await world.close(); });

const EMAIL = "edu@gmail.test";
type GoogleSignIn = Extract<AccountSyncSignIn, { provider: "google" }>;

async function googleWorld() {
  world = await accountWorld();
  world.google.addUser(EMAIL);
}

async function connected(names: string[]) {
  await googleWorld();
  const devices: AccountDevice[] = [];
  let phrase = "";
  for (const name of names) {
    const device = await world.device(name);
    const signedIn = await device.signInWithGoogle(EMAIL);
    if (signedIn.phrase) phrase = signedIn.phrase;
    else await device.ok("POST", "/key", { phrase });
    devices.push(device);
  }
  return { devices, phrase };
}

const poll = (device: AccountDevice) => device.ok<AccountSyncPoll>("POST", "/signin/poll", {});
const portOf = (started: GoogleSignIn) => Number(new URL(new URL(started.authUrl).searchParams.get("redirect_uri")!).port);
const reachable = (port: number, host = "127.0.0.1") => new Promise<boolean>((resolve) => {
  const socket = connect(port, host);
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", () => resolve(false));
});
const own = (device: AccountDevice) => world.google.files(EMAIL).filter((file) => file.name.startsWith(`devices/${device.device.id}/`));
const headOf = (device: AccountDevice) => JSON.parse(own(device).find((file) => file.name.endsWith("/HEAD"))!.bytes.toString("utf8")) as { files: Record<string, string> };

it("signs in with Google in the system browser: PKCE, only the app folder, and a page that says to go back", async () => {
  await googleWorld();
  const a = await world.device("A");
  const started = await a.startGoogle();
  const query = new URL(started.authUrl).searchParams;
  expect(Object.fromEntries(query)).toMatchObject({
    client_id: FAKE_GOOGLE_CLIENT.id, response_type: "code", scope: "openid email https://www.googleapis.com/auth/drive.appdata",
    access_type: "offline", prompt: "consent", code_challenge_method: "S256",
  });
  expect(query.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
  expect(query.get("code_challenge")).toMatch(/^[\w-]{43}$/u);
  expect(query.get("state")!.length).toBeGreaterThanOrEqual(32);
  expect(started.authUrl).not.toContain(FAKE_GOOGLE_CLIENT.secret);
  expect(await poll(a)).toEqual({ state: "pending", interval: 1000 });

  const page = await a.browser(started, EMAIL);
  expect(page.text).toContain("Done. Go back to Edu Bot.");
  const done = await poll(a) as AccountSyncConnected;
  expect(done.state).toBe("connected");
  expect(done.phrase).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){13}$/u);
  expect(done.view).toMatchObject({ account: { provider: "google", label: EMAIL }, status: { state: "ok", lastOkAt: null } });
  expect(world.google.files(EMAIL).map((file) => file.name).sort()).toEqual([FORMAT_FILE, KEYCHECK_FILE]);
  expect(a.vault.accountSync()).toMatchObject({ provider: "google", label: EMAIL, accountId: expect.stringMatching(/^1\d{20}$/u) });
  expect(await reachable(portOf(started)), "the listener closed").toBe(false);
});

it("exchanges the code only with this sign-in's own PKCE verifier", async () => {
  await googleWorld();
  const a = await world.device("A");
  const started = await a.startGoogle();
  const forged = new URL(started.authUrl);
  forged.searchParams.set("code_challenge", "A".repeat(43));
  await a.browser({ ...started, authUrl: forged.toString() }, EMAIL);
  expect((await a.call("POST", "/signin/poll", {})).body).toMatchObject({ code: "google-refused" });
  expect(a.vault.accountSync()).toBeNull();
  expect(world.google.files(EMAIL)).toEqual([]);
});

it("refuses a page with another state or path, and keeps waiting for this sign-in's own", async () => {
  await googleWorld();
  const a = await world.device("A");
  const started = await a.startGoogle();
  const back = await world.google.consent(started.authUrl, EMAIL);
  const forged = new URL(back);
  forged.searchParams.set("state", "not-this-sign-in");
  const refused = await fetch(forged);
  expect(refused.status).toBe(400);
  expect(await refused.text()).toContain("isn&#39;t part of the sign-in Edu Bot started");
  expect((await fetch(`http://127.0.0.1:${portOf(started)}/favicon.ico`)).status).toBe(404);
  expect(await poll(a)).toEqual({ state: "pending", interval: 1000 });
  expect((await fetch(back)).status).toBe(200);
  expect((await poll(a)).state).toBe("connected");
});

it("closes the listener after the timeout and on cancel", async () => {
  await googleWorld();
  const a = await world.device("A", { googleSignInMs: 150 });
  const started = await a.startGoogle();
  expect(await reachable(portOf(started))).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(await reachable(portOf(started))).toBe(false);
  expect(await poll(a)).toEqual({ state: "expired" });

  const again = await a.startGoogle();
  expect((await a.ok("POST", "/signin/cancel", {})).status).toEqual({ state: "off" });
  expect(await reachable(portOf(again))).toBe(false);
  expect(await poll(a)).toEqual({ state: "expired" });
  await expect(a.browser(again, EMAIL)).rejects.toThrow();
  expect(a.vault.accountSync()).toBeNull();
});

const lan = Object.values(networkInterfaces()).flat().find((one) => one?.family === "IPv4" && !one.internal)?.address;
it.skipIf(!lan)("takes the browser back only on this computer's loopback, never from the network", async () => {
  await googleWorld();
  const a = await world.device("A");
  const started = await a.startGoogle();
  expect(await reachable(portOf(started), lan)).toBe(false);
  expect(await reachable(portOf(started))).toBe(true);
});

it("says so when the person does not allow it on Google's page", async () => {
  await googleWorld();
  const a = await world.device("A");
  const started = await a.startGoogle();
  expect((await a.browser(started, { deny: true })).text).toContain("Google didn&#39;t give access");
  expect(await poll(a)).toEqual({ state: "denied" });
  expect(a.vault.accountSync()).toBeNull();
});

it("treats invalid_grant on refresh as signed out and keeps every bot and chat; signing in again needs no phrase", async () => {
  const { devices: [a, b] } = await connected(["A", "B"]);
  const bot = a.store.createBot({ name: "Se queda", soul: "Aquí.\n" });
  a.store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Guardado" });
  for (const device of [a, b]) await device.sync();
  world.google.expireAccessTokens();
  expect((await a.sync()).status.state, "an access token Google stopped taking is refreshed").toBe("ok");
  world.google.revoke(b.vault.accountSync()!.token!);
  world.google.expireAccessTokens();
  const after = await b.sync();
  expect(after.status).toEqual({ state: "signed-out" });
  expect(after.account).toEqual({ provider: "google", label: EMAIL });
  expect(b.vault.accountSync()?.token).toBeUndefined();
  expect(texts(b, bot.threadId)).toContain("Guardado");
  const again = await b.signInWithGoogle(EMAIL);
  expect(again.view.status.state).toBe("ok");
  expect(again.phrase).toBeUndefined();
});

it("lists the app folder page by page, reads eight files at a time, and waits out Drive's rate limits", async () => {
  const { devices: [a, b] } = await connected(["A", "B"]);
  for (let at = 0; at < 20; at++) a.store.createBot({ name: `Bot ${at}`, soul: `Número ${at}.\n` });
  await a.sync();
  world.google.peakInFlight();
  const listed = world.google.requests.length;
  await b.sync();
  expect(world.google.requests.slice(listed).filter((line) => line === "GET /drive/v3/files").length, "more than one page").toBeGreaterThan(2);
  const peak = world.google.peakInFlight();
  expect(peak, "in parallel").toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);
  expect(b.store.bots.filter((bot) => bot.name.startsWith("Bot ")).length).toBe(20);

  const waited = world.waits.length;
  world.google.rateLimit({ times: 1, status: 403, reason: "rateLimitExceeded" });
  expect((await a.sync()).status.state).toBe("ok");
  world.google.rateLimit({ times: 1, status: 429, retryAfter: 3 });
  expect((await b.sync()).status.state).toBe("ok");
  const waits = world.waits.slice(waited);
  expect(waits[0]).toBeGreaterThanOrEqual(1000);
  expect(waits[0]).toBeLessThan(1250);
  expect(waits[1]).toBe(3000);
  world.google.rateLimit({ times: 1, status: 429, retryAfter: 3600 });
  expect((await a.sync()).status, "a long wait is left to the runner").toEqual({ state: "error", code: "rate-limited", message: "Google asked Edu Bot to wait before syncing again." });
  world.google.rateLimit({ times: 1, status: 403, reason: "storageQuotaExceeded" });
  expect((await a.sync()).status, "a full Drive is a refusal, not a wait").toMatchObject({ state: "error", code: "google-refused" });
  expect((await a.sync()).status.state).toBe("ok");
});

it("keeps the last full sync visible when a write stops between its uploads and HEAD, and the next write cleans up", async () => {
  const { devices: [a, b] } = await connected(["A", "B"]);
  const bot = a.store.createBot({ name: "Versión 1", soul: "Uno.\n" });
  await a.sync();
  await b.sync();
  expect(b.store.bot(bot.id)?.name).toBe("Versión 1");

  a.store.patchBot(bot.id, { name: "Versión 2" });
  a.store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Nuevo mensaje" });
  world.google.failNext((method, path) => method === "PATCH" && path.startsWith("/upload/drive/v3/files/"));
  expect((await a.sync()).status.state, "the HEAD update failed").toBe("offline");
  const named = new Set(Object.values(headOf(a).files));
  const leftovers = own(a).filter((file) => !file.name.endsWith("/HEAD") && !named.has(file.id));
  expect(leftovers.length, "the uploads landed, but HEAD does not name them").toBeGreaterThan(0);

  expect((await b.sync()).status.state).toBe("ok");
  expect(b.store.bot(bot.id)?.name, "B still sees A's last full sync").toBe("Versión 1");
  expect(texts(b, bot.threadId)).not.toContain("Nuevo mensaje");

  expect((await a.sync()).status.state).toBe("ok");
  const head = headOf(a);
  expect(own(a).map((file) => file.id).sort(), "only HEAD and the files it names are left").toEqual([...Object.values(head.files), own(a).find((file) => file.name.endsWith("/HEAD"))!.id].sort());
  await b.sync();
  expect(b.store.bot(bot.id)?.name).toBe("Versión 2");
  expect(texts(b, bot.threadId)).toContain("Nuevo mensaje");
});

it("lets exactly one keycheck survive when two first computers connect at once; the other needs the key", async () => {
  await googleWorld();
  const a = await world.device("A");
  const b = await world.device("B");
  const started = [await a.startGoogle(), await b.startGoogle()];
  await a.browser(started[0]!, EMAIL);
  await b.browser(started[1]!, EMAIL);
  world.google.holdCreates(4);
  const [first, second] = await Promise.all([poll(a), poll(b)]) as AccountSyncConnected[];
  const names = world.google.files(EMAIL).map((file) => file.name).sort();
  expect(names, "one format.json and one keycheck").toEqual([FORMAT_FILE, KEYCHECK_FILE]);
  const winner = first!.phrase ? first! : second!;
  const loser = winner === first ? second! : first!;
  expect(winner.view.status.state).toBe("ok");
  expect(loser.phrase).toBeUndefined();
  expect(loser.view.status).toEqual({ state: "key-needed" });

  const [made, waiting] = winner === first ? [a, b] : [b, a];
  await waiting.ok("POST", "/key", { phrase: winner.phrase });
  const bot = made.store.createBot({ name: "Primero", soul: "Ganó.\n" });
  await made.sync();
  await waiting.sync();
  expect(waiting.store.bot(bot.id)?.name).toBe("Primero");
});

it("switches from GitHub to Google: the computer starts over in Drive and keeps its data", async () => {
  world = await accountWorld();
  world.fake.addUser("edu");
  const person = world.google.addUser(EMAIL);
  const a = await world.device("A");
  const b = await world.device("B");
  const onGitHub = await a.signIn("edu");
  await b.signIn("edu");
  await b.ok("POST", "/key", { phrase: onGitHub.phrase });
  const bot = a.store.createBot({ name: "Mío", soul: "De A.\n" });
  a.store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Antes del cambio" });
  for (const device of [a, b]) await device.sync();
  const device = a.device.id;

  await a.ok("POST", "/disconnect", {});
  a.vault.setAccountSync({ ...a.vault.accountSync()!, accountId: person.sub });
  const onGoogle = await a.signInWithGoogle(EMAIL);
  expect(onGoogle.phrase, "Drive gets its own key").toBeTruthy();
  expect(onGoogle.phrase).not.toBe(onGitHub.phrase);
  expect(onGoogle.view).toMatchObject({ account: { provider: "google", label: EMAIL }, device: { id: device }, devices: [] });
  expect(a.store.bot(bot.id)?.name).toBe("Mío");
  await a.sync();

  const c = await world.device("C");
  await c.signInWithGoogle(EMAIL);
  await c.ok("POST", "/key", { phrase: onGoogle.phrase });
  await c.sync();
  expect(c.store.bot(bot.id)?.name, "the first sync sends everything to Drive").toBe("Mío");
  expect(texts(c, bot.threadId)).toContain("Antes del cambio");
  expect((await b.sync()).status.state, "GitHub's computers sync on there").toBe("ok");
});
