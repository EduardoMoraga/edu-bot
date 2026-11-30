import { afterEach, expect, it } from "vitest";

import type { AccountSyncHandoffCheck, AccountSyncHandoffComputers, AccountSyncView } from "../../shared/account-sync.ts";
import { tailnetStatus, tailnetWhois } from "../testing/fake-tailscale.ts";
import { accountWorld, type AccountDevice, type AccountWorld } from "../testing/sync-account-devices.ts";
import { tailnetCallerTrusted } from "../tailnet-trust.ts";
import { HANDOFF_TTL_MS } from "./key-handoff.ts";
import { recoveryPhrase } from "./phrase.ts";
import { newSyncKey } from "./seal.ts";

let world: AccountWorld;
afterEach(async () => { await world.close(); });

const LOGIN = "edu";
const ASKER_ADDRESS = "100.100.2.2";
const trusted = () => tailnetCallerTrusted(JSON.stringify(tailnetStatus()), JSON.stringify(tailnetWhois({ address: ASKER_ADDRESS })), ASKER_ADDRESS);
const stranger = () => tailnetCallerTrusted(JSON.stringify(tailnetStatus()), JSON.stringify(tailnetWhois({ address: ASKER_ADDRESS, login: "someone@example.com" })), ASKER_ADDRESS);

/** A holds the key; B signed in to the same GitHub account and finds A on Tailscale. */
async function pair(options: { caller?: typeof trusted; askerLogin?: string } = {}) {
  world = await accountWorld();
  world.fake.addUser(LOGIN);
  const a = await world.device("MacBook", { caller: options.caller ?? trusted });
  const first = await a.signIn(LOGIN);
  const b = await world.device("Omarchy", { tailnetPeers: async () => [{ id: "macbook.tail1234.ts.net", name: "MacBook", address: a.origin }] });
  if (options.askerLogin) {
    world.fake.addUser(options.askerLogin);
    const other = await world.device("Otro");
    await other.signIn(options.askerLogin);
  }
  expect((await b.signIn(options.askerLogin ?? LOGIN)).view.status).toEqual({ state: "key-needed" });
  return { a, b, phrase: first.phrase! };
}

const ask = (b: AccountDevice) => b.ok<AccountSyncView>("POST", "/handoff/ask", { computer: "macbook.tail1234.ts.net" });
const check = (b: AccountDevice) => b.ok<AccountSyncHandoffCheck>("POST", "/handoff/check", {});
const pending = async (a: AccountDevice) => (await a.ok("GET", "")).keyAsks;

it("gives the key to the person's other computer once they say yes on the computer that holds it", async () => {
  const { a, b, phrase } = await pair();
  const afterConnect = world.responses.length;
  expect(await b.ok<AccountSyncHandoffComputers>("GET", "/handoff")).toEqual({ computers: [{ id: "macbook.tail1234.ts.net", name: "MacBook" }] });
  expect((await ask(b)).asking).toEqual({ name: "MacBook", expiresAt: expect.any(Number) });
  const asks = await pending(a);
  expect(asks).toEqual([{ id: expect.any(String), name: "Omarchy", expiresAt: expect.any(Number) }]);
  expect((await check(b)).state, "nothing leaves before the person answers").toBe("waiting");

  await a.ok("POST", "/handoff/answer", { id: asks[0]!.id, give: true });
  expect(await pending(a)).toEqual([]);
  const got = await check(b);
  expect(got.state).toBe("got");
  expect(got.view.status).toEqual({ state: "ok", lastOkAt: null });
  expect(got.view.asking).toBeNull();
  expect(b.vault.accountSync()?.key).toBe(a.vault.accountSync()?.key);

  const bot = a.store.createBot({ name: "Ventas", soul: "Vende.\n" });
  await a.sync();
  await b.sync();
  expect(b.store.bot(bot.id)?.name).toBe("Ventas");

  const key = a.vault.accountSync()!.key!;
  for (const text of [...world.responses.slice(afterConnect), ...world.logs]) {
    expect(text).not.toContain(key);
    expect(text).not.toContain(Buffer.from(key, "hex").toString("base64url"));
    expect(text).not.toContain(phrase);
  }
  expect((await b.call("POST", "/handoff/ask", { computer: "macbook.tail1234.ts.net" })).body, "a computer with the key asks no more").toMatchObject({ code: "bad-request" });
});

it("gives nothing when the person says no, and each ask is collected only once", async () => {
  const { a, b } = await pair();
  await ask(b);
  const [one] = await pending(a);
  await a.ok("POST", "/handoff/answer", { id: one!.id, give: false });
  expect((await check(b)).state).toBe("denied");
  expect(b.vault.accountSync()?.key).toBeUndefined();
  expect((await b.ok("GET", "")).status).toEqual({ state: "key-needed" });
  expect((await a.call("POST", "/handoff/answer", { id: one!.id, give: true })).body).toMatchObject({ code: "handoff-gone" });
});

it("lets an unanswered ask expire after five minutes on both computers", async () => {
  const { a, b } = await pair();
  await ask(b);
  world.advance(HANDOFF_TTL_MS - 1000);
  expect(await pending(a)).toHaveLength(1);
  world.advance(1000);
  expect(await pending(a)).toEqual([]);
  expect((await check(b)).state).toBe("expired");
  expect((await b.ok("GET", "")).asking).toBeNull();
});

it("refuses a computer signed in to another GitHub account", async () => {
  const { a, b } = await pair({ askerLogin: "someone-else" });
  expect((await b.call("POST", "/handoff/ask", { computer: "macbook.tail1234.ts.net" })).body).toMatchObject({ code: "handoff-other-account" });
  expect(await pending(a)).toEqual([]);
});

it("refuses a computer signed in with Google when the one asked syncs with GitHub, even under the same account id", async () => {
  world = await accountWorld();
  world.fake.addUser(LOGIN);
  world.google.addUser("edu@gmail.test");
  const a = await world.device("MacBook", { caller: trusted });
  await a.signIn(LOGIN);
  await (await world.device("Primero")).signInWithGoogle("edu@gmail.test");
  const b = await world.device("Omarchy", { tailnetPeers: async () => [{ id: "macbook.tail1234.ts.net", name: "MacBook", address: a.origin }] });
  expect((await b.signInWithGoogle("edu@gmail.test")).view.status).toEqual({ state: "key-needed" });
  b.vault.setAccountSync({ ...b.vault.accountSync()!, accountId: a.vault.accountSync()!.accountId });
  expect((await b.call("POST", "/handoff/ask", { computer: "macbook.tail1234.ts.net" })).body).toMatchObject({ code: "handoff-other-account" });
  expect(await pending(a)).toEqual([]);
});

it("refuses a computer that Tailscale does not vouch for as one of the owner's own", async () => {
  const { a, b } = await pair({ caller: stranger });
  const refused = await b.call("POST", "/handoff/ask", { computer: "macbook.tail1234.ts.net" });
  expect(refused).toMatchObject({ status: 409, body: { code: "handoff-not-trusted" } });
  expect(await pending(a)).toEqual([]);
  expect((await b.call("POST", "/handoff/ask", { computer: "unknown.tail1234.ts.net" })).body).toMatchObject({ code: "handoff-unknown-computer" });
});

it("keeps a key only when it opens the synced data", async () => {
  const { a, b } = await pair();
  const stale = newSyncKey();
  a.vault.setAccountSync({ ...a.vault.accountSync()!, key: stale.toString("hex") });
  await ask(b);
  const [one] = await pending(a);
  await a.ok("POST", "/handoff/answer", { id: one!.id, give: true });
  expect((await b.call("POST", "/handoff/check", {})).body).toMatchObject({ code: "handoff-wrong-key" });
  expect(b.vault.accountSync()?.key).toBeUndefined();
  expect((await b.ok("GET", "")).status).toEqual({ state: "key-needed" });
  expect((await b.call("POST", "/key", { phrase: recoveryPhrase(stale) })).body, "nor does it as a phrase").toMatchObject({ code: "phrase-wrong" });
});
