import { afterEach, expect, it } from "vitest";

import type { AccountSyncMerged, AccountSyncView } from "../../shared/account-sync.ts";
import { accountWorld, type AccountDevice, type AccountWorld } from "../testing/sync-account-devices.ts";
import { texts } from "../testing/sync-devices.ts";

let world: AccountWorld;
afterEach(async () => { await world.close(); });

const LOGIN = "edu";
const skillMd = (name: string, body: string) => `---\nname: ${name}\ndescription: ${body}\n---\n\n${body}\n`;

async function twoComputers(): Promise<[AccountDevice, AccountDevice]> {
  world = await accountWorld();
  world.fake.addUser(LOGIN);
  const macbook = await world.device("MacBook-Pro-de-Eduardo");
  const mini = await world.device("Mac-mini-de-EduardoMoraga");
  return [macbook, mini];
}

async function connect(devices: AccountDevice[]): Promise<void> {
  let phrase = "";
  for (const device of devices) {
    const signedIn = await device.signIn(LOGIN);
    if (signedIn.phrase) phrase = signedIn.phrase;
    else expect((await device.ok("POST", "/key", { phrase })).status.state).toBe("ok");
  }
}

const syncAll = async (devices: AccountDevice[], rounds = 2) => { for (let round = 0; round < rounds; round++) for (const device of devices) await device.sync(); };
const named = (device: AccountDevice, name: string) => device.store.bots.filter((bot) => bot.name === name);
const allTexts = (device: AccountDevice, botId: string) => (device.store.bot(botId)?.tasks ?? []).flatMap((task) => texts(device, task.threadId));
const say = (device: AccountDevice, threadId: string, text: string) => device.store.appendMessage(threadId, { role: "user", kind: "text", text });

it("offers same-named bots from two computers as one, and merging makes one bot on both with every chat, memory, skill, routine and room", async () => {
  const [macbook, mini] = await twoComputers();
  const rugolHere = macbook.store.createBot({ name: "Rugol", soul: "Rugol del MacBook.\n" });
  say(macbook, rugolHere.threadId, "Hola desde el MacBook");
  macbook.workspace.writeMemoryFile(rugolHere.id, "# Memoria\n\n- Eduardo usa el MacBook para escribir.\n");
  expect("error" in macbook.skills.installSkill(rugolHere.id, "upload", [{ path: "SKILL.md", content: skillMd("resumen", "Resume en tres puntos.") }])).toBe(false);
  macbook.store.createBot({ name: "Edu" });
  macbook.store.createBot({ name: "Albert-Daily" });

  const rugolThere = mini.store.createBot({ name: "Rugol", soul: "Rugol del Mac mini.\n" });
  say(mini, rugolThere.threadId, "Hola desde el Mac mini");
  const second = mini.store.createTask(rugolThere.id, "Segunda conversación")!;
  say(mini, second.threadId, "Otra conversación del Mac mini");
  mini.workspace.writeMemoryFile(rugolThere.id, "# Memoria\n\n- Eduardo usa el Mac mini para las finanzas.\n");
  expect("error" in mini.skills.installSkill(rugolThere.id, "upload", [{ path: "SKILL.md", content: skillMd("finanzas", "Revisa gastos.") }])).toBe(false);
  const routine = mini.routines.create({ name: "Resumen diario", prompt: "Resume el día.", botId: rugolThere.id, enabled: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: world.now() + 60_000 } });
  const finanzas = mini.store.createBot({ name: "Finanzas" });
  const room = mini.store.createGroup("Equipo", [rugolThere.id, finanzas.id], false);
  mini.store.createBot({ name: "edu " });

  await connect([macbook, mini]);
  await syncAll([macbook, mini]);
  for (const device of [macbook, mini]) {
    expect(named(device, "Rugol"), `${device.name}: before merging, sync shows both`).toHaveLength(2);
    const { duplicates } = await device.ok("GET", "");
    expect(duplicates.map((group) => [group.name.trim().toLowerCase(), group.bots.length])).toEqual([["edu", 2], ["rugol", 2]]);
  }
  const seen = await mini.ok("GET", "");
  expect(seen.devices, "the other computer says its environment id").toEqual([{ id: macbook.device.id, name: "MacBook-Pro-de-Eduardo", environmentId: "env-macbook-pro-de-eduardo" }]);
  const rugol = (await macbook.ok("GET", "")).duplicates.find((group) => group.name === "Rugol")!;
  expect(rugol.bots.find((bot) => bot.id === rugolThere.id)?.chats).toBe(2);

  const merged = await macbook.ok<AccountSyncMerged>("POST", "/merge", { keep: rugolHere.id, merge: [rugolThere.id] });
  expect(merged).toMatchObject({ chats: 2, memory: 1, skills: 1, routines: 1, rooms: 1 });
  expect(merged.view.duplicates.map((group) => group.name.trim().toLowerCase())).toEqual(["edu"]);
  const edus = merged.view.duplicates[0]!.bots.map((bot) => bot.id);
  await macbook.ok<AccountSyncMerged>("POST", "/merge", { keep: edus[0], merge: [edus[1]] });
  await syncAll([macbook, mini]);

  for (const device of [macbook, mini]) {
    const where = device.name;
    expect(device.store.bots.map((bot) => bot.name.trim().toLowerCase()).sort(), `${where}: one flat list`).toEqual(["albert-daily", "edu", "finanzas", "rugol"]);
    expect((await device.ok("GET", "")).duplicates, where).toEqual([]);
    const kept = device.store.bot(rugolHere.id)!;
    expect(kept.soul, `${where}: the kept bot keeps its instructions`).toBe("Rugol del MacBook.\n");
    expect(allTexts(device, kept.id), where).toEqual(expect.arrayContaining(["Hola desde el MacBook", "Hola desde el Mac mini", "Otra conversación del Mac mini"]));
    const memory = device.workspace.readMemoryFile(kept.id).text;
    expect(memory, where).toContain("MacBook para escribir");
    expect(memory, where).toContain("Mac mini para las finanzas");
    expect(device.skills.listSkills(kept.id).map((skill) => skill.name).sort(), where).toEqual(["finanzas", "resumen"]);
    expect(device.routines.listRoutines().map((one) => [one.name, one.botId]), where).toEqual([["Resumen diario", kept.id]]);
    expect(device.store.group(room.id)?.memberIds.sort(), where).toEqual([kept.id, finanzas.id].sort());
  }
  expect(mini.routines.listRoutines()[0]!.id, "the routine moved under a new id").not.toBe(routine.id);
});

it("keeps apart bots the person says are different, on this computer, and refuses to merge bots of different names", async () => {
  const [macbook, mini] = await twoComputers();
  const here = macbook.store.createBot({ name: "Notas" });
  const there = mini.store.createBot({ name: "Notas" });
  const other = macbook.store.createBot({ name: "Otro" });
  expect((await macbook.call("POST", "/merge", { keep: here.id, merge: [other.id] })).status, "not connected yet").toBe(409);
  await connect([macbook, mini]);
  await syncAll([macbook, mini]);

  const refused = await macbook.call("POST", "/merge", { keep: here.id, merge: [other.id] });
  expect(refused).toEqual({ status: 400, body: { error: "Only bots of the same name are made one.", code: "bad-request" } });
  expect((await macbook.call("POST", "/merge", { keep: here.id, merge: ["no-such-bot"] })).body).toMatchObject({ code: "unknown-bot" });

  const apart = await macbook.ok<AccountSyncView>("POST", "/duplicates/dismiss", { ids: [there.id, here.id] });
  expect(apart.duplicates).toEqual([]);
  expect((await mini.ok("GET", "")).duplicates.map((group) => group.name), "the other computer still asks").toEqual(["Notas"]);
  expect(named(macbook, "Notas")).toHaveLength(2);
});
