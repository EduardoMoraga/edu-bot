import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { checkDataFormat, DATA_FORMAT, dataFormatStepProblem, readDataFormat, stampDataFormat, type ReleasedDataFormat } from "../data-format.ts";
import { skillMd, syncSpace, texts, type SyncDevice } from "../testing/sync-devices.ts";

let world: ReturnType<typeof syncSpace>;
afterEach(() => world.close());

async function devices(...names: string[]): Promise<SyncDevice[]> {
  world = syncSpace();
  const made: SyncDevice[] = [];
  for (const name of names) made.push(await world.device(name));
  return made;
}

const say = (device: SyncDevice, threadId: string, text: string, role: "user" | "bot" = "user") =>
  device.store.appendMessage(threadId, { role, kind: "text", text });

describe("account sync between data folders", () => {
  it("brings a bot made on A to B with the same SOUL.md, skills, memory and chat", async () => {
    const [a, b] = await devices("Mac mini", "MacBook");
    const bot = a.store.createBot({ name: "Analista", soul: "Lee los datos antes de opinar.\n" });
    expect("error" in a.skills.installSkill(bot.id, "upload", [{ path: "SKILL.md", content: skillMd("resumen", "Resume en tres puntos.") }])).toBe(false);
    a.skills.setSkillEnabled(bot.id, "resumen", true);
    a.workspace.writeMemoryFile(bot.id, "# Memoria\n\n- Eduardo prefiere tablas.\n");
    say(a, bot.threadId, "¿Cómo van las ventas?");
    say(a, bot.threadId, "Subieron 4 %.", "bot");

    await a.sync();
    await b.sync();

    const there = b.store.bot(bot.id)!;
    expect(there).toMatchObject({ name: "Analista", soul: "Lee los datos antes de opinar.\n" });
    expect(b.skills.listSkills(bot.id)).toEqual([expect.objectContaining({ name: "resumen", enabled: true })]);
    expect(b.skills.readSkillFile(bot.id, "resumen")).toContain("Resume en tres puntos.");
    expect(b.workspace.readMemoryFile(bot.id).text).toContain("Eduardo prefiere tablas.");
    expect(texts(b, bot.threadId)).toEqual(texts(a, bot.threadId));
    expect(texts(b, bot.threadId).slice(-2)).toEqual(["¿Cómo van las ventas?", "Subieron 4 %."]);
  });

  it("brings a chat made on B to A, then merges messages written on both with none lost or doubled", async () => {
    const [a, b] = await devices("A", "B");
    const bot = a.store.createBot({ name: "Ventas" });
    await a.sync();
    await b.sync();
    const task = b.store.createTask(bot.id, "Plan del lunes")!;
    say(b, task.threadId, "Arma el plan del lunes.");
    await b.sync();
    await a.sync();
    expect(a.store.taskByThread(bot.id, task.threadId)?.title).toBe("Plan del lunes");
    expect(texts(a, task.threadId)).toEqual(["Arma el plan del lunes."]);

    say(a, task.threadId, "Desde A: agrega clientes nuevos.");
    say(b, task.threadId, "Desde B: agrega metas.");
    say(a, task.threadId, "Desde A: y el presupuesto.");
    await a.sync();
    await b.sync();
    await a.sync();

    const expected = ["Arma el plan del lunes.", "Desde A: agrega clientes nuevos.", "Desde B: agrega metas.", "Desde A: y el presupuesto."].sort();
    for (const device of [a, b]) {
      const rows = device.store.messagesFor(task.threadId);
      expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
      expect(texts(device, task.threadId).sort()).toEqual(expected);
    }
  });

  it("keeps both versions when the same bot changed on A and on B while they were apart", async () => {
    const [a, b] = await devices("Mac mini", "MacBook");
    const bot = a.store.createBot({ name: "Analista", soul: "Primera versión.\n" });
    await a.sync();
    await b.sync();

    a.store.setSoul(bot.id, "Versión de A.\n");
    b.store.setSoul(bot.id, "Versión de B.\n");
    await a.sync();
    await b.sync();
    await a.sync();
    await b.sync();

    for (const device of [a, b]) {
      expect(device.store.bots.map((one) => [one.name, one.soul]).sort(([x], [y]) => x!.localeCompare(y!))).toEqual([
        ["Analista", "Versión de B.\n"],
        ["Analista (desde Mac mini)", "Versión de A.\n"],
      ]);
    }
    expect(a.folder.notices()).toEqual([expect.objectContaining({ key: `soul:${bot.id}`, name: bot.id, device: "Mac mini" })]);
  });

  it("carries a delete from A, and an older record on C does not bring the bot back", async () => {
    const [a, b, c] = await devices("A", "B", "C");
    const bot = a.store.createBot({ name: "Temporal" });
    await a.sync();
    await c.sync();
    c.store.patchBot(bot.id, { title: "Editado en C" });
    await c.sync();
    await a.sync();
    expect(a.store.bot(bot.id)?.title).toBe("Editado en C");

    a.store.deleteBot(bot.id);
    await a.sync();
    await c.sync();
    await b.sync();
    for (const device of [a, b, c]) for (let round = 0; round < 2; round++) await device.sync();

    for (const device of [a, b, c]) expect(device.store.bot(bot.id)).toBeNull();
  });

  it("does not send a work computer's chats or memory until that bot's chats are allowed from it", async () => {
    world = syncSpace();
    const home = await world.device("Mac mini");
    const work = await world.device("FFM", { work: true });
    const bot = home.store.createBot({ name: "Informes" });
    await home.sync();
    await work.sync();

    say(work, bot.threadId, "Dato interno de FFM.");
    work.workspace.writeMemoryFile(bot.id, "- Nota escrita en FFM.\n");
    work.store.setSoul(bot.id, "Instrucciones nuevas desde FFM.\n");
    await work.sync();
    await home.sync();
    expect(home.store.bot(bot.id)?.soul).toBe("Instrucciones nuevas desde FFM.\n");
    expect(texts(home, bot.threadId)).not.toContain("Dato interno de FFM.");
    expect(home.workspace.readMemoryFile(bot.id).text).not.toContain("Nota escrita en FFM.");

    work.folder.setPolicy({ work: true, chatsFromHere: [bot.id] });
    await work.sync();
    await home.sync();
    expect(texts(home, bot.threadId)).toContain("Dato interno de FFM.");
    expect(home.workspace.readMemoryFile(bot.id).text).toContain("Nota escrita en FFM.");
  });

  it("rebases paths in SOUL.md and MEMORY.md between a Windows data folder and a Unix one", async () => {
    world = syncSpace();
    const windows = "C:\\Users\\Edu\\.edubot";
    const ffm = await world.device("FFM", { pathRoot: windows });
    const unix = "/home/edu/.edubot";
    const omarchy = await world.device("omarchy", { pathRoot: unix });
    const bot = ffm.store.createBot({ name: "Rutas" });
    ffm.store.setSoul(bot.id, `Lee ${windows}\\workspaces\\${bot.id}\\notas.md antes de responder.\n`);
    ffm.workspace.writeMemoryFile(bot.id, `- El informe está en ${windows}\\workspaces\\${bot.id}\\informe.md\n`);
    await ffm.sync();
    await omarchy.sync();

    expect(omarchy.store.bot(bot.id)?.soul).toBe(`Lee ${unix}/workspaces/${bot.id}/notas.md antes de responder.\n`);
    expect(omarchy.workspace.readMemoryFile(bot.id).text).toContain(`- El informe está en ${unix}/workspaces/${bot.id}/informe.md`);

    omarchy.workspace.writeMemoryFile(bot.id, `${omarchy.workspace.readMemoryFile(bot.id).text}- La copia está en ${unix}/workspaces/${bot.id}/copia.md\n`);
    await omarchy.sync();
    await ffm.sync();
    expect(ffm.workspace.readMemoryFile(bot.id).text).toContain(`- La copia está en ${windows}\\workspaces\\${bot.id}\\copia.md`);
  });

  it("runs a routine only on the device it runs on; one from before sync runs where it is", async () => {
    let now = Date.parse("2026-12-01T09:00:00Z");
    world = syncSpace();
    const [a, b, c] = [await world.device("A", { now: () => now }), await world.device("B", { now: () => now }), await world.device("C", { now: () => now })];
    const bot = a.store.createBot({ name: "Rutinas" });
    const routine = a.routines.create({ name: "Resumen", prompt: "Resume el día.", botId: bot.id, enabled: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: now + 60_000 } });
    await a.sync();
    await b.sync();
    expect(b.routines.listRoutines()).toEqual([expect.objectContaining({ id: routine.id, runsOn: a.device.id, enabled: true })]);

    const unsynced = c.store.createBot({ name: "Local" });
    c.routines.create({ name: "Sin sincronizar", prompt: "Hazlo.", botId: unsynced.id, enabled: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: now + 60_000 } });
    now += 2 * 60_000;
    for (const device of [a, b, c]) await device.routines.tick();
    await new Promise((resolve) => setImmediate(resolve));

    expect(a.started).toEqual([bot.id]);
    expect(b.started).toEqual([]);
    expect(c.started).toEqual([unsynced.id]);
  });

  it("refuses a wrong key, and a file changed or moved in the shared space", async () => {
    const [a, b] = await devices("A", "B");
    a.store.createBot({ name: "Privado" });
    await a.sync();
    const files = world.space.files;
    const before = new Map(files);

    const { newSyncKey } = await import("./seal.ts");
    await expect(b.sync({ key: newSyncKey() })).rejects.toThrow("This sync key does not open the synced data.");
    expect(files).toEqual(before);

    const [first, second] = [...files.keys()].filter((path) => path.includes("/records/"));
    const changed = Uint8Array.from(files.get(first!)!);
    changed[changed.length - 20]! ^= 1;
    files.set(first!, changed);
    await expect(b.sync()).rejects.toThrow("was changed or moved");

    files.set(first!, before.get(second!)!);
    files.set(second!, before.get(first!)!);
    await expect(b.sync()).rejects.toThrow("was changed or moved");
    expect(b.store.bots).toEqual([]);

    for (const [path, bytes] of before) files.set(path, bytes);
    await b.sync();
    expect(b.store.bots.map((one) => one.name)).toEqual(["Privado"]);
  });

  it("sends on the next sync what a failed write left behind", async () => {
    const [a, b] = await devices("A", "B");
    const bot = a.store.createBot({ name: "Paciente" });
    say(a, bot.threadId, "Primer mensaje.");
    const offline = { ...a.transport, writeOwn: async () => { throw new Error("offline"); } };
    await expect(a.sync({ transport: offline })).rejects.toThrow("offline");
    expect(world.space.files.size).toBe(0);

    await a.sync();
    await b.sync();
    expect(b.store.bot(bot.id)?.name).toBe("Paciente");
    expect(texts(b, bot.threadId)).toEqual(texts(a, bot.threadId));
  });

  it("changes and writes nothing when the same sync runs twice in a row", async () => {
    const [a, b] = await devices("A", "B");
    const bot = a.store.createBot({ name: "Completo", soul: "Todo junto.\n" });
    a.skills.installSkill(bot.id, "upload", [{ path: "SKILL.md", content: skillMd("pasos", "Escribe pasos cortos.") }]);
    a.library.installLibrarySkill({ name: "tono", instructions: skillMd("tono", "Habla claro."), source: "test", reviewState: "approved" });
    a.workspace.writeMemoryFile(bot.id, "- Recuerda el lunes.\n");
    a.store.createGroup("Equipo", [bot.id]);
    a.routines.create({ name: "Diario", prompt: "Resume.", botId: bot.id, enabled: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
    say(a, bot.threadId, "Hola.");
    await a.sync();
    await b.sync();
    say(b, bot.threadId, "Hola desde B.");
    for (let round = 0; round < 2; round++) for (const device of [a, b]) await device.sync();

    const snapshot = () => JSON.stringify({ space: [...world.space.files].map(([path, bytes]) => [path, Buffer.from(bytes).toString("base64")]),
      ...Object.fromEntries([a, b].map((device) => [device.name, { files: dataFiles(device.data), chats: device.store.bots.map((one) => device.store.messagesFor(one.threadId)) }])) });
    const before = snapshot();
    expect([await a.sync(), await b.sync()].map((result) => [result.wrote, result.applied])).toEqual([[0, 0], [0, 0]]);
    expect(snapshot()).toBe(before);
    expect(b.library.readLibrarySkillFile("tono")).toContain("Habla claro.");
    expect(b.store.groups.map((group) => group.name)).toEqual(["Equipo"]);
    expect(texts(a, bot.threadId)).toEqual(texts(b, bot.threadId));
  });
});

describe("the data format", () => {
  it("stays the one the last release reads, so that release opens a synced data folder", async () => {
    const released = JSON.parse(readFileSync(join(import.meta.dirname, "..", "data-format-released.json"), "utf8")) as ReleasedDataFormat;
    const [a, b] = await devices("A", "B");
    stampDataFormat(b.data, released.version, released);
    const bot = a.store.createBot({ name: "Formato" });
    a.routines.create({ name: "Diario", prompt: "Resume.", botId: bot.id, enabled: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
    await a.sync();
    await b.sync();

    expect(dataFormatStepProblem(DATA_FORMAT, released)).toBeNull();
    expect(() => checkDataFormat(b.data, released.version, released.reads, released.writes)).not.toThrow();
    expect(readDataFormat(b.data)).toMatchObject({ format: released.writes, writtenBy: released.version });
    const routines = JSON.parse(readFileSync(join(b.data, "routines.json"), "utf8")) as { routines: Array<Record<string, unknown>> };
    expect(routines.routines.map((routine) => [routine.name, routine.runsOn])).toEqual([["Diario", a.device.id]]);
    expect(JSON.parse(readFileSync(join(b.data, "bots.json"), "utf8"))).toEqual([expect.objectContaining({ id: bot.id, name: "Formato" })]);
  });
});

function dataFiles(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (!/\.db(?:-wal|-shm)?$/.test(entry.name)) out[path.slice(root.length)] = readFileSync(path, "utf8");
    }
  };
  walk(root);
  return out;
}
