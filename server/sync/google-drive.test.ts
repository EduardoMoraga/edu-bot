import { afterEach, expect, it } from "vitest";

import { localOnlyFetch } from "../testing/fake-github-sync.ts";
import { FAKE_GOOGLE_CLIENT, startFakeGoogle, type FakeGoogle } from "../testing/fake-google.ts";
import { googleProvider } from "./google-drive.ts";
import { FORMAT_FILE, KEYCHECK_FILE, layout, TransportRefused } from "./transport.ts";

let fake: FakeGoogle;
afterEach(async () => { await fake.close(); });

const EMAIL = "edu@gmail.test";
const bytes = (text: string) => Buffer.from(text);

async function signedIn() {
  const provider = googleProvider({ hosts: fake.hosts, clientId: FAKE_GOOGLE_CLIENT.id, clientSecret: FAKE_GOOGLE_CLIENT.secret, fetch: localOnlyFetch(), sleep: async () => {} });
  const started = await provider.signIn!.start("en");
  if (started.provider !== "google") throw new Error("not Google's sign-in");
  await fetch(await fake.consent(started.authUrl, EMAIL));
  const polled = await provider.signIn!.poll();
  if (polled.state !== "signed-in") throw new Error(`sign-in ${polled.state}`);
  return { provider, secret: polled.secret };
}

it("writes only this computer's folder, and the root files only while the app folder has none", async () => {
  fake = await startFakeGoogle();
  fake.addUser(EMAIL);
  const { provider, secret } = await signedIn();
  const mine = (await provider.open(secret, "mine")).transport;
  await mine.writeOwn([{ path: FORMAT_FILE, bytes: bytes("{}") }, { path: KEYCHECK_FILE, bytes: bytes("check") }, { path: layout.manifest("mine"), bytes: bytes("m") }]);
  const stored = fake.files(EMAIL).length;
  const other = (await provider.open(secret, "other")).transport;
  await expect(other.writeOwn([{ path: layout.manifest("mine"), bytes: bytes("taken") }])).rejects.toThrow(TransportRefused);
  await expect(other.writeOwn([{ path: KEYCHECK_FILE, bytes: bytes("mine now") }, { path: layout.manifest("other"), bytes: bytes("o") }])).rejects.toThrow(TransportRefused);
  expect(fake.files(EMAIL).length, "nothing landed").toBe(stored);
  expect(Buffer.from((await other.read(KEYCHECK_FILE))!).toString()).toBe("check");
  expect(await other.list()).toEqual([layout.manifest("mine"), FORMAT_FILE, KEYCHECK_FILE].sort());
  expect(fake.files(EMAIL).map((file) => file.name).sort(), "the HEAD names the manifest; its own name is the logical path").toEqual(["devices/mine/HEAD", layout.manifest("mine"), FORMAT_FILE, KEYCHECK_FILE].sort());
});

it("refuses an id_token made for another app", async () => {
  fake = await startFakeGoogle();
  fake.addUser(EMAIL);
  fake.wrongAudienceNext();
  await expect(signedIn()).rejects.toMatchObject({ provider: "google", trouble: "refused" });
});
