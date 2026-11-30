import { createHash } from "node:crypto";
import { z } from "zod";

import { isSkillName } from "../../shared/skill-md.ts";
import { applyChatMerge, liveChats, planChatMerge, type ChatsSide } from "../cloud-chat-merge.ts";
import { ROUTINE_FIELDS } from "../cloud-send-kinds.ts";
import { memoryFiles, mergeMemoryText } from "../cloud-send-memory.ts";
import { DATA_DIR } from "../config.ts";
import { newId } from "../contracts.ts";
import { journalMemoryWrite } from "../memory-journal.ts";
import { parseMemoryPath } from "../memory-store.ts";
import { withCheckFields } from "../routine-load.ts";
import type { Routine, RoutineManager } from "../routines.ts";
import {
  installLibrarySkill, readLibrarySkillFile, readSkillLibraryIndex, retireLibrarySkill, setLibrarySkillReviewState, updateLibrarySkill,
} from "../skill-library.ts";
import { installSkill, listSkills, readSkillFile, removeSkill, setSkillEnabled } from "../skills.ts";
import type { BotRecord, GroupRecord, GroupTaskRecord, Store, TaskRecord } from "../store.ts";
import { restorePaths } from "../workspace-backup-paths.ts";
import { contentHash, entityKey, splitKey, type ChatChunk, type ChatOwner, type EntityKey, type Kind } from "./records.ts";

/** How every device's records name its data folder, so a path into it reads right on each computer. */
export const PORTABLE_ROOT = "/edu-bot-data";

/** Fields of a bot that mean the same on every computer. Left out on purpose: working folders, engine instances and
 * homes, approval levels and grants, connected apps and databases, browser profiles, cloud computers, team ownership. */
const BOT_FIELDS = [
  "name", "title", "description", "notifications", "color", "mascotExpression", "mascotBody", "mascotFaceColor", "modelSelection", "section",
  "speakReplies", "replyStyle", "voice", "liveVoice", "voiceNotes", "voiceNoteEveryReply", "memoryEnabled", "memoryUpkeep", "toolsOff", "toolScope",
  "parkDirectMessages", "browser", "recordBrowserSteps", "cacheKeepWarm", "helperModel", "hidden", "pinned", "playbooks", "projects", "assignedSkills",
  "createdAt",
] as const satisfies ReadonlyArray<keyof BotRecord>;
const ROOM_FIELDS = [
  "name", "memberIds", "defaultResponder", "bulletin", "description", "section", "setupCompletedAt", "setupSkippedAt", "audienceFloor",
  "turnTimeoutMinutes", "turnsPerMember",
] as const satisfies ReadonlyArray<keyof GroupRecord>;
const BOT_TASK_FIELDS = ["threadId", "title", "createdAt", "titleFromFirstMessage", "archivedAt", "pinned", "projectId"] as const satisfies ReadonlyArray<keyof TaskRecord>;
const GROUP_TASK_FIELDS = ["threadId", "title", "createdAt", "titleFromFirstMessage", "pinned"] as const satisfies ReadonlyArray<keyof GroupTaskRecord>;
const ROUTINE_TEXTS = ["prompt"] as const;

export interface LocalEntity {
  key: EntityKey;
  data: unknown;
  create?: Record<string, string>;
  /** The bot whose chats and memory these are, for a work computer's choice of what it sends. */
  bot?: string;
}

/** One kind of entity as this device holds it, in the portable form records carry. */
export interface KindPort {
  list(): LocalEntity[];
  read(id: string): LocalEntity | null;
  apply(id: string, data: unknown, create: Record<string, string> | undefined): void;
  remove(id: string): void;
  /** Keeps this device's version under a new id, named for this device; returns that id's key. */
  copy?(local: LocalEntity, device: string): EntityKey;
  /** Both versions' content together, for a kind where nothing is ever overwritten. */
  merge?(current: unknown, incoming: unknown): unknown;
}

export interface LocalThread { threadId: string; owner: ChatOwner; bot?: string; task: Record<string, unknown>; rows: ChatChunk["rows"]; leaf: string | null }
export type ChatArrival = "added" | "waiting" | "missing";

export interface LocalSide {
  /** Where this device keeps its data, and so its sync state. */
  dataDir: string;
  kinds: Record<Kind, KindPort>;
  /** A copy of a message with paths into this data folder named under PORTABLE_ROOT. */
  portableMessage(row: ChatChunk["rows"][number]): ChatChunk["rows"][number];
  threads(): LocalThread[];
  addChat(chunk: Pick<ChatChunk, "threadId" | "owner" | "task" | "rows" | "leaf">): ChatArrival;
  /** A routine with no device to run on is given this one, where it has always run. */
  placeRoutines(device: string): void;
}

export interface LocalDeps {
  store: Store;
  routines: RoutineManager | null;
  /** A turn runs in this conversation now, so arriving messages wait for the next sync. */
  busy?: (threadId: string) => boolean;
  /** How this device's texts name its data folder; its real path unless given. */
  pathRoot?: string;
}

const pick = (source: object, names: readonly string[]): Record<string, unknown> => Object.fromEntries(names
  .filter((name) => (source as Record<string, unknown>)[name] !== undefined).map((name) => [name, structuredClone((source as Record<string, unknown>)[name])]));
const same = (a: unknown, b: unknown) => contentHash(a ?? null) === contentHash(b ?? null);
const copyId = (key: EntityKey, data: unknown) => `c${createHash("sha256").update(`${key}\n${contentHash(data)}`).digest("hex").slice(0, 31)}`;
const copyName = (name: string, device: string) => `${name} (desde ${device})`.slice(0, 120);
const slug = (device: string) => device.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20) || "otro";
const splitPair = (id: string): [string, string] => { const at = id.indexOf("/"); return [id.slice(0, at), id.slice(at + 1)]; };

const textData = z.object({ text: z.string().max(4 * 1024 * 1024) });
const skillData = z.object({ text: z.string().max(512 * 1024), enabled: z.boolean() });
const libraryData = z.object({ text: z.string().max(512 * 1024), reviewState: z.enum(["approved", "disabled"]) });
const headData = z.object({ owner: z.object({ kind: z.enum(["bot", "group"]), id: z.string() }), title: z.string(), pinned: z.boolean(), archivedAt: z.number().nullable() });
const botData = z.object({ name: z.string().min(1).max(200), createdAt: z.number() }).passthrough();
const roomData = z.object({ name: z.string().min(1).max(200), memberIds: z.array(z.string()) }).passthrough();
const routineData = z.object({ name: z.string(), botId: z.string(), target: z.enum(["bot", "room-goal"]), enabled: z.boolean(), runsOn: z.string() }).passthrough();

class Unreadable extends Error {}
function parsed<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new Unreadable("a synced record does not have the shape this version reads");
  return result.data;
}

function renamedSkill(text: string, name: string): string {
  return text.replace(/^name:[^\n]*$/m, `name: ${name}`);
}

export function localSide({ store, routines, busy = () => false, pathRoot = DATA_DIR }: LocalDeps): LocalSide {
  const out = restorePaths(pathRoot, PORTABLE_ROOT);
  const into = () => restorePaths(PORTABLE_ROOT, pathRoot);
  const syncable = (bot: BotRecord | null | undefined): bot is BotRecord => !!bot && !bot.defaultBot && !bot.movedTo && !bot.home;
  const bots = () => store.bots.filter(syncable);
  const rooms = () => store.groups.filter((group) => !group.dm);
  const firstThread = (tasks: ReadonlyArray<{ threadId: string; createdAt: number }> | undefined, fallback: string) =>
    [...tasks ?? []].sort((a, b) => a.createdAt - b.createdAt)[0]?.threadId ?? fallback;
  const each = <T>(list: () => readonly T[], entity: (item: T) => LocalEntity | null, id: (item: T) => string) => ({
    list: () => list().flatMap((item) => { const made = entity(item); return made ? [made] : []; }),
    read: (wanted: string) => { const item = list().find((candidate) => id(candidate) === wanted); return item === undefined ? null : entity(item); },
  });

  function botEntity(bot: BotRecord): LocalEntity {
    return { key: entityKey("bot", bot.id), data: pick(bot, BOT_FIELDS), create: { thread: firstThread(bot.tasks, bot.threadId) } };
  }
  function makeBot(id: string, data: Record<string, unknown>, soul: string, thread: string): void {
    const fields = pick(data, BOT_FIELDS) as Partial<BotRecord>;
    store.createBot({ name: fields.name, title: fields.title, description: fields.description, soul, color: fields.color, mascotExpression: fields.mascotExpression,
      mascotBody: fields.mascotBody, mascotFaceColor: fields.mascotFaceColor, modelSelection: fields.modelSelection, section: fields.section, toolScope: fields.toolScope },
    { id, threadId: thread, seedMessages: false, settle: (bot) => Object.assign(bot, fields) });
  }
  function copyBot(botId: string, device: string, key: EntityKey, data: unknown, part: "bot" | "soul"): EntityKey {
    const bot = store.bot(botId)!;
    const id = copyId(key, data);
    if (!store.bot(id)) {
      const definition = part === "bot" ? data as Record<string, unknown> : pick(bot, BOT_FIELDS);
      const soul = part === "soul" ? into().text((data as { text: string }).text) : bot.soul ?? "";
      makeBot(id, { ...definition, name: copyName(String(definition.name ?? bot.name), device) }, soul, newId());
    }
    return entityKey(part, id);
  }

  const bot: KindPort = {
    ...each(bots, botEntity, (item) => item.id),
    apply(id, data, create) {
      const fields = parsed(botData, data);
      const held = store.bot(id);
      if (!held) return makeBot(id, fields, "", create?.thread ?? newId());
      if (!syncable(held)) return;
      const patch = Object.fromEntries(BOT_FIELDS.filter((name) => !same(held[name], fields[name])).map((name) => [name, structuredClone(fields[name])]));
      if (Object.keys(patch).length) store.patchBot(id, patch as Partial<BotRecord>);
    },
    remove(id) { if (syncable(store.bot(id)) && store.deleteBot(id)) routines?.removeForBot(id); },
    copy: (local, device) => copyBot(splitKey(local.key).id, device, local.key, local.data, "bot"),
  };

  const soul: KindPort = {
    ...each(bots, (item) => ({ key: entityKey("soul", item.id), data: { text: out.text(item.soul ?? "") } }), (item) => item.id),
    apply(id, data) {
      const { text } = parsed(textData, data);
      const held = store.bot(id);
      const local = into().text(text);
      if (syncable(held) && (held.soul ?? "") !== local) store.setSoul(id, local);
    },
    remove() {},
    copy: (local, device) => copyBot(splitKey(local.key).id, device, local.key, local.data, "soul"),
  };

  const skillsOf = () => bots().flatMap((item) => listSkills(item.id).map((listing) => ({ bot: item.id, listing })));
  function skillEntity({ bot: botId, listing }: ReturnType<typeof skillsOf>[number]): LocalEntity | null {
    const text = readSkillFile(botId, listing.name);
    return text === null ? null : { key: entityKey("skill", `${botId}/${listing.name}`), data: { text, enabled: listing.enabled }, bot: botId };
  }
  function putSkill(botId: string, name: string, text: string, enabled: boolean): void {
    if (!syncable(store.bot(botId)) || !isSkillName(name)) return;
    if (listSkills(botId).some((listing) => listing.name === name)) removeSkill(botId, name);
    const installed = installSkill(botId, "sync", [{ path: "SKILL.md", content: text }]);
    if ("error" in installed) throw new Unreadable(installed.error);
    if (enabled) setSkillEnabled(botId, name, true);
  }
  const skill: KindPort = {
    ...each(skillsOf, skillEntity, (item) => `${item.bot}/${item.listing.name}`),
    apply(id, data) {
      const [botId, name] = splitPair(id);
      const { text, enabled } = parsed(skillData, data);
      putSkill(botId, name, text, enabled);
    },
    remove(id) { const [botId, name] = splitPair(id); if (syncable(store.bot(botId))) removeSkill(botId, name); },
    copy(local, device) {
      const [botId, name] = splitPair(splitKey(local.key).id);
      const { text, enabled } = parsed(skillData, local.data);
      const renamed = `${name}-desde-${slug(device)}`.slice(0, 64).replace(/-$/, "");
      putSkill(botId, renamed, renamedSkill(text, renamed), enabled);
      return entityKey("skill", `${botId}/${renamed}`);
    },
  };

  const librarySkills = () => Object.values(readSkillLibraryIndex());
  function putLibrary(name: string, text: string, reviewState: "approved" | "disabled"): void {
    if (!isSkillName(name)) return;
    const held = readSkillLibraryIndex()[name];
    const outcome = !held ? installLibrarySkill({ name, instructions: text, source: "sync", reviewState })
      : readLibrarySkillFile(name) === text ? null : updateLibrarySkill({ name, instructions: text, expectSha256: held.sha256, source: "sync" });
    if (outcome && "error" in outcome) throw new Unreadable(outcome.error);
    if (readSkillLibraryIndex()[name]?.reviewState !== reviewState) setLibrarySkillReviewState(name, reviewState);
  }
  const library: KindPort = {
    ...each(librarySkills, (entry) => {
      const text = readLibrarySkillFile(entry.name);
      return text === null ? null : { key: entityKey("library", entry.name), data: { text, reviewState: entry.reviewState } };
    }, (entry) => entry.name),
    apply(name, data) { const { text, reviewState } = parsed(libraryData, data); putLibrary(name, text, reviewState); },
    remove(name) { const held = readSkillLibraryIndex()[name]; if (held) retireLibrarySkill(name, held.sha256); },
    copy(local, device) {
      const { text, reviewState } = parsed(libraryData, local.data);
      const renamed = `${splitKey(local.key).id}-desde-${slug(device)}`.slice(0, 64).replace(/-$/, "");
      putLibrary(renamed, renamedSkill(text, renamed), reviewState);
      return entityKey("library", renamed);
    },
  };

  function makeRoom(id: string, data: Record<string, unknown>, thread: string): void {
    const members = (data.memberIds as string[]).filter((member) => store.bot(member));
    if (!members.length) return;
    const room = store.createGroup(String(data.name), members, false, typeof data.section === "string" ? data.section : undefined,
      { bulletin: typeof data.bulletin === "string" ? data.bulletin : "", defaultResponder: data.defaultResponder as GroupRecord["defaultResponder"],
        completed: data.setupCompletedAt != null, id, threadId: thread });
    patchRoom(room, data);
  }
  function patchRoom(room: GroupRecord, data: Record<string, unknown>): void {
    const wanted: Record<string, unknown> = { ...pick(data, ROOM_FIELDS), memberIds: (data.memberIds as string[]).filter((member) => store.bot(member)) };
    const patch = Object.fromEntries(ROOM_FIELDS.filter((name) => !same(room[name], wanted[name])).map((name) => [name, wanted[name]]));
    if (Object.keys(patch).length) store.patchGroup(room.id, patch);
  }
  const room: KindPort = {
    ...each(rooms, (item) => ({ key: entityKey("room", item.id), data: pick(item, ROOM_FIELDS), create: { thread: firstThread(item.tasks, item.threadId) } }), (item) => item.id),
    apply(id, data, create) {
      const fields = parsed(roomData, data);
      const held = store.group(id);
      if (!held) makeRoom(id, fields, create?.thread ?? newId());
      else if (!held.dm) patchRoom(held, fields);
    },
    remove(id) { if (store.group(id) && !store.group(id)!.dm) store.deleteGroup(id); },
    copy(local, device) {
      const id = copyId(local.key, local.data);
      const fields = parsed(roomData, local.data);
      if (!store.group(id)) makeRoom(id, { ...fields, name: copyName(fields.name, device) }, newId());
      return entityKey("room", id);
    },
  };

  const routineList = () => (routines?.listRoutines() ?? []).filter((item) => syncable(store.bot(item.botId)));
  function routineEntity(item: Routine): LocalEntity {
    const data = pick(item, [...ROUTINE_FIELDS, "enabled", "runsOn"]);
    out.fields(data);
    for (const text of ROUTINE_TEXTS) if (typeof data[text] === "string") data[text] = out.text(data[text]);
    return { key: entityKey("routine", item.id), data };
  }
  function putRoutine(id: string, data: Record<string, unknown>): void {
    if (!routines || !syncable(store.bot(String(data.botId)))) return;
    const paths = into(), arriving = structuredClone(data);
    paths.fields(arriving);
    for (const text of ROUTINE_TEXTS) if (typeof arriving[text] === "string") arriving[text] = paths.text(arriving[text]);
    const enabled = arriving.enabled === true;
    let restart = false;
    routines.adopt((held) => {
      const at = held.routines.findIndex((candidate) => candidate.id === id);
      const kept = at < 0 ? null : held.routines[at]!;
      restart = enabled && (!kept || !kept.enabled || !same(kept.schedule, arriving.schedule));
      const next = withCheckFields({ ...kept, ...pick(arriving, [...ROUTINE_FIELDS, "runsOn"]), id, enabled: enabled && !restart,
        nextRunAt: restart ? null : kept?.nextRunAt ?? null, createdAt: Number(arriving.createdAt ?? kept?.createdAt ?? Date.now()), updatedAt: Date.now() } as Routine);
      if (kept) held.routines[at] = next; else held.routines.unshift(next);
      return [next];
    });
    if (!restart) return;
    try { routines.update(id, { enabled: true }); } catch (error) {
      console.warn(`[account-sync] routine ${id} arrived switched off: ${(error as Error).message}`);
    }
  }
  const routine: KindPort = {
    ...each(routineList, routineEntity, (item) => item.id),
    apply(id, data) { putRoutine(id, parsed(routineData, data)); },
    remove(id) { routines?.remove(id); },
    copy(local, device) {
      const fields = parsed(routineData, local.data);
      const id = copyId(local.key, local.data);
      if (!routines?.listRoutines().some((item) => item.id === id)) putRoutine(id, { ...fields, name: copyName(fields.name, device), enabled: false });
      return entityKey("routine", id);
    },
  };

  const memoryOf = () => bots().flatMap((item) => memoryFiles(item.id).map((file) => ({ bot: item.id, file })));
  const memory: KindPort = {
    ...each(memoryOf, ({ bot: botId, file }) => ({ key: entityKey("memory", `${botId}/${file.path}`), data: { text: out.text(file.text) }, bot: botId }),
      (item) => `${item.bot}/${item.file.path}`),
    apply(id, data) {
      const [botId, path] = splitPair(id);
      if (!syncable(store.bot(botId))) return;
      parseMemoryPath(path);
      const text = into().text(parsed(textData, data).text);
      if (memoryFiles(botId).find((file) => file.path === path)?.text !== text) journalMemoryWrite(botId, path, text, { actor: "import", via: "sync" });
    },
    remove() {},
    merge: (current, incoming) => ({ text: mergeMemoryText(current === undefined ? "" : parsed(textData, current).text, parsed(textData, incoming).text) }),
  };

  function headEntity(owner: ChatOwner, task: TaskRecord | GroupTaskRecord, botId?: string): LocalEntity {
    return { key: entityKey("chat", task.threadId), data: { owner, title: task.title, pinned: task.pinned === true, archivedAt: "archivedAt" in task ? task.archivedAt ?? null : null }, bot: botId };
  }
  const heads = () => [
    ...bots().flatMap((item) => (item.tasks ?? []).map((task) => headEntity({ kind: "bot", id: item.id }, task, item.id))),
    ...rooms().flatMap((item) => (item.tasks ?? []).map((task) => headEntity({ kind: "group", id: item.id }, task))),
  ];
  const chat: KindPort = {
    list: heads,
    read: (threadId) => heads().find((head) => head.key === entityKey("chat", threadId)) ?? null,
    apply(threadId, data) {
      const { owner, title, pinned, archivedAt } = parsed(headData, data);
      if (owner.kind === "bot" && syncable(store.bot(owner.id)) && store.taskByThread(owner.id, threadId)) store.patchTask(owner.id, threadId, { title, pinned, archivedAt: archivedAt ?? undefined });
      if (owner.kind === "group" && store.groupTaskByThread(owner.id, threadId)) store.patchGroupTask(owner.id, threadId, { title, pinned, archivedAt });
    },
    remove(threadId) {
      const owner = store.botByThread(threadId);
      if (syncable(owner ?? undefined) && (owner!.tasks?.length ?? 0) > 1) { store.deleteTask(owner!.id, threadId); return; }
      const group = store.groups.find((item) => !item.dm && item.tasks?.some((task) => task.threadId === threadId));
      if (group && (group.tasks?.length ?? 0) > 1) store.deleteGroupTask(group.id, threadId);
    },
  };

  const kinds: Record<Kind, KindPort> = { library, bot, soul, skill, room, routine, memory, chat };

  return {
    dataDir: DATA_DIR,
    kinds,
    portableMessage(row) {
      const copy = structuredClone(row);
      restorePaths(pathRoot, PORTABLE_ROOT).message(copy);
      return copy;
    },
    threads() {
      const thread = (owner: ChatOwner, task: TaskRecord | GroupTaskRecord, fields: readonly string[], botId?: string): LocalThread => ({
        threadId: task.threadId, owner, bot: botId, task: pick(task, fields), rows: store.messagesFor(task.threadId), leaf: store.activeLeaf(task.threadId),
      });
      return [
        ...bots().flatMap((item) => (item.tasks ?? []).map((task) => thread({ kind: "bot", id: item.id }, task, BOT_TASK_FIELDS, item.id))),
        ...rooms().flatMap((item) => (item.tasks ?? []).map((task) => thread({ kind: "group", id: item.id }, task, GROUP_TASK_FIELDS))),
      ];
    },
    addChat({ threadId, owner, task, rows, leaf }) {
      if (busy(threadId)) return "waiting";
      const thread: ChatsSide["thread"] = (wanted) => wanted === threadId ? { rows, leaf } : { rows: [], leaf: null };
      let from: ChatsSide;
      if (owner.kind === "bot") {
        const held = store.bot(owner.id);
        if (!syncable(held)) return "missing";
        from = { bots: [{ id: held.id, threadId: held.threadId, tasks: [task as unknown as TaskRecord] }], groups: [], thread };
      } else {
        const held = store.group(owner.id);
        if (!held || held.dm) return "missing";
        from = { bots: [], groups: [{ id: held.id, threadId: held.threadId, tasks: [task as unknown as GroupTaskRecord], dm: false }], thread };
      }
      const plan = planChatMerge(from, liveChats(store));
      const paths = into();
      for (const planned of plan.threads) for (const row of planned.added) paths.message(row);
      applyChatMerge(store, plan);
      return "added";
    },
    placeRoutines(device) {
      if (!routines || routines.listRoutines().every((item) => item.runsOn)) return;
      routines.adopt((held) => held.routines.filter((item) => !item.runsOn).map((item) => Object.assign(item, { runsOn: device })));
    },
  };
}
