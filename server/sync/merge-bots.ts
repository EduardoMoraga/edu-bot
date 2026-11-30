import { applyChatMerge, liveChats, planChatMerge } from "../cloud-chat-merge.ts";
import { memoryFiles, mergeMemoryText } from "../cloud-send-memory.ts";
import { newId } from "../contracts.ts";
import { journalMemoryWrite } from "../memory-journal.ts";
import type { RoutineManager } from "../routines.ts";
import { installSkill, listSkills, readSkillFile, setSkillEnabled } from "../skills.ts";
import type { BotRecord, Store, TaskRecord } from "../store.ts";
import type { AccountSyncDuplicate } from "../../shared/account-sync.ts";

const fold = (name: string) => name.normalize("NFKC").replace(/\s+/gu, " ").trim().toLocaleLowerCase();

/** Bots account sync carries: what `localSide` lists. */
export const mergeable = (bot: BotRecord | null | undefined): bot is BotRecord => !!bot && !bot.defaultBot && !bot.movedTo && !bot.home;

/** Where two of the person's computers each had a bot of the same name, sync shows both: these are offered as one. */
export function duplicateBots(store: Pick<Store, "bots" | "messagesFor">, dismissed: ReadonlySet<string>): AccountSyncDuplicate[] {
  const byName = new Map<string, BotRecord[]>();
  for (const bot of store.bots.filter(mergeable)) byName.set(fold(bot.name), [...byName.get(fold(bot.name)) ?? [], bot]);
  return [...byName.values()].filter((bots) => bots.length > 1 && !dismissed.has(duplicateKey(bots.map((bot) => bot.id)))).map((bots) => ({
    name: bots[0]!.name,
    bots: bots.map((bot) => {
      const tasks = bot.tasks ?? [];
      const lastAt = Math.max(0, ...tasks.map((task) => task.updatedAt ?? task.createdAt));
      return { id: bot.id, name: bot.name, ...(bot.title ? { title: bot.title } : {}), chats: tasks.filter((task) => store.messagesFor(task.threadId).length > 0).length, lastAt: lastAt || null };
    }).sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)),
  })).sort((a, b) => a.name.localeCompare(b.name));
}

/** The same set of bots, said the same way whatever order they come in. */
export const duplicateKey = (ids: readonly string[]): string => [...ids].sort().join(" ");

export interface MergeDeps {
  store: Store;
  routines: RoutineManager | null;
  /** Deletes a bot as the app does, after its chats, memory, skills and routines are the kept bot's. */
  deleteBot(id: string): unknown;
}

export interface MergeOutcome { chats: number; memory: number; skills: number; routines: number; rooms: number }

/**
 * Makes `others` part of `keep`, which keeps its own name, instructions and settings. Every conversation of the others is
 * copied to `keep` under a new conversation id, so sync sends it whole to every computer (one already sent under the old
 * id is never sent again); memory files are merged into `keep`'s; skills `keep` lacks are added; routines and rooms now
 * name `keep`. Then the others are deleted, which sync carries to the other computers.
 */
export async function mergeBots({ store, routines, deleteBot }: MergeDeps, keep: string, others: readonly string[]): Promise<MergeOutcome> {
  const kept = store.bot(keep);
  if (!mergeable(kept)) throw new Error(`No bot ${keep} to keep.`);
  const outcome: MergeOutcome = { chats: 0, memory: 0, skills: 0, routines: 0, rooms: 0 };
  for (const otherId of others) {
    const other = store.bot(otherId);
    if (otherId === keep || !mergeable(other)) throw new Error(`No bot ${otherId} to merge.`);
    outcome.chats += copyChats(store, other, keep);
    outcome.memory += mergeMemory(other.id, keep);
    outcome.skills += copySkills(other.id, keep);
    outcome.routines += moveRoutines(routines, other.id, keep);
    outcome.rooms += moveRooms(store, other.id, keep);
    await deleteBot(other.id);
  }
  return outcome;
}

function copyChats(store: Store, from: BotRecord, to: string): number {
  const target = store.bot(to)!;
  const fresh = (from.tasks ?? []).filter((task) => store.messagesFor(task.threadId).length > 0).map((task) => ({ task, threadId: newId() }));
  if (!fresh.length) return 0;
  const rows = new Map<string, { rows: ReturnType<Store["messagesFor"]>; leaf: string | null }>(fresh.map(({ task, threadId }) => [threadId, { rows: store.messagesFor(task.threadId), leaf: store.activeLeaf(task.threadId) }]));
  const plan = planChatMerge({
    bots: [{ id: target.id, threadId: target.threadId, projects: target.projects, tasks: fresh.map(({ task, threadId }) => ({ ...structuredClone(task), threadId, projectId: undefined }) as TaskRecord) }],
    groups: [],
    thread: (threadId) => rows.get(threadId) ?? { rows: [], leaf: null },
  }, liveChats(store));
  applyChatMerge(store, plan);
  return plan.conversations;
}

function mergeMemory(from: string, to: string): number {
  let changed = 0;
  const held = new Map(memoryFiles(to).map((file) => [file.path, file.text]));
  for (const file of memoryFiles(from)) {
    const merged = mergeMemoryText(held.get(file.path) ?? "", file.text);
    if (merged === held.get(file.path)) continue;
    journalMemoryWrite(to, file.path, merged, { actor: "import", via: "merge" });
    changed++;
  }
  return changed;
}

function copySkills(from: string, to: string): number {
  const held = new Set(listSkills(to).map((listing) => listing.name));
  let added = 0;
  for (const listing of listSkills(from)) {
    const text = held.has(listing.name) ? null : readSkillFile(from, listing.name);
    if (text === null) continue;
    if ("error" in installSkill(to, "sync", [{ path: "SKILL.md", content: text }])) continue;
    if (listing.enabled) setSkillEnabled(to, listing.name, true);
    added++;
  }
  return added;
}

/** A routine moves under a new id: on another computer, the old one goes with its bot, and the new one arrives. */
function moveRoutines(routines: RoutineManager | null, from: string, to: string): number {
  const moving = routines?.listRoutines().filter((routine) => routine.botId === from) ?? [];
  if (!routines || !moving.length) return 0;
  routines.adopt((held) => {
    const made = moving.map((routine) => ({ ...structuredClone(held.routines.find((one) => one.id === routine.id)!), id: newId(), botId: to, updatedAt: Date.now() }));
    held.routines.unshift(...made);
    return made;
  });
  for (const routine of moving) routines.remove(routine.id);
  return moving.length;
}

function moveRooms(store: Store, from: string, to: string): number {
  let moved = 0;
  for (const room of store.groups.filter((group) => !group.dm && group.memberIds.includes(from))) {
    const memberIds = [...new Set(room.memberIds.map((member) => (member === from ? to : member)))];
    const lead = room.defaultResponder;
    const defaultResponder = lead?.kind === "member" && lead.botId === from ? { ...lead, botId: to }
      : lead?.kind === "auto" && lead.fallbackBotId === from ? { ...lead, fallbackBotId: to } : lead;
    store.patchGroup(room.id, { memberIds, ...(defaultResponder !== lead ? { defaultResponder } : {}) });
    moved++;
  }
  return moved;
}
