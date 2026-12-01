// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AccountSyncView } from "../../shared/account-sync";
import { setLocale } from "@/lib/i18n";
import type { Routine } from "@/lib/routines";

const calls: Array<{ path: string; body?: unknown }> = [];
let view: AccountSyncView;
vi.mock("@/state/store", () => ({
  api: async (path: string, init?: RequestInit) => { calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined }); return view; },
}));
vi.mock("@/lib/companion-bridge", () => ({ pageIsThisComputer: () => true }));

const { runsElsewhereLine, syncPlaces, useRunsOnChoice } = await import("./RoutineRunsOn");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
const synced: AccountSyncView = { status: { state: "ok", lastOkAt: 1 }, account: { provider: "github", label: "edu" }, device: { id: "d-here", name: "omarchy" }, policy: { work: false, chatsFromHere: [] }, providers: { google: true, github: true },
  devices: [{ id: "d-mac", name: "MacBook" }], notices: [], duplicates: [], keyAsks: [], asking: null };

beforeEach(() => {
  setLocale("es");
  calls.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setLocale("en");
});

let save: (id: string) => Promise<void> = async () => {};
function Editor({ routine }: { routine?: Routine }): ReactNode {
  const choice = useRunsOnChoice(routine);
  save = choice.save;
  return createElement("div", null, choice.field);
}
const flush = () => act(async () => { for (let at = 0; at < 5; at++) await Promise.resolve(); });

it("says where a routine runs when it is another of the person's computers, and nothing when it runs here", () => {
  const places = syncPlaces(synced);
  expect(runsElsewhereLine({ runsOn: "d-mac" }, places)).toBe("Se ejecuta en MacBook");
  expect(runsElsewhereLine({ runsOn: "d-here" }, places)).toBeNull();
  expect(runsElsewhereLine({ runsOn: undefined }, places)).toBeNull();
  expect(runsElsewhereLine({ runsOn: "d-gone" }, places)).toBe("Se ejecuta en Otro computador");
  expect(syncPlaces({ ...synced, status: { state: "off" } }), "not connected: nothing to choose").toBeNull();
});

it("offers this computer and the others by name, and places the routine once it is saved", async () => {
  view = synced;
  act(() => root.render(createElement(Editor, { routine: { id: "r1", runsOn: "d-here" } as Routine })));
  await flush();
  const select = host.querySelector<HTMLSelectElement>("[data-routine-runs-on] select")!;
  expect([...select.options].map((option) => option.textContent)).toEqual(["Este computador", "MacBook"]);
  expect(host.querySelector("label")?.textContent).toBe("Se ejecuta en");
  await save("r1");
  expect(calls.filter((call) => call.path === "/api/account-sync/routine"), "unchanged: nothing sent").toEqual([]);
  await act(async () => { select.value = "d-mac"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await save("r1");
  expect(calls.at(-1)).toEqual({ path: "/api/account-sync/routine", body: { routineId: "r1", runsOn: "d-mac" } });
});

it("shows no select while account sync is not connected", async () => {
  view = { ...synced, status: { state: "off" }, device: null };
  act(() => root.render(createElement(Editor, {})));
  await flush();
  expect(host.querySelector("[data-routine-runs-on]")).toBeNull();
});
