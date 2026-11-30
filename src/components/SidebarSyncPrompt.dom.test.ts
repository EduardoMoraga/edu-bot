// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AccountSyncView } from "../../shared/account-sync";
import { setLocale } from "@/lib/i18n";

let view: AccountSyncView | Error;
let settingsOpen = false;
const dispatch = vi.fn();
vi.mock("@/state/store", () => ({
  api: async () => { if (view instanceof Error) throw view; return view; },
}));
vi.mock("@/state/store-select", () => ({ useStoreSelector: (pick: (state: unknown) => unknown) => pick({ appSettingsOpen: settingsOpen }), useStoreDispatch: () => dispatch }));
vi.mock("@/lib/companion-bridge", () => ({ pageIsThisComputer: () => true }));

const { SidebarSyncPrompt } = await import("./SidebarSyncPrompt");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

const base: AccountSyncView = { status: { state: "off" }, account: null, device: null, policy: { work: false, chatsFromHere: [] }, providers: { google: true, github: true }, devices: [], notices: [], duplicates: [], keyAsks: [], asking: null };
const text = () => host.textContent ?? "";
const flush = () => act(async () => { for (let at = 0; at < 5; at++) await Promise.resolve(); });

async function show(next: AccountSyncView | Error) {
  view = next;
  act(() => root.render(createElement(SidebarSyncPrompt, { icons: false })));
  await flush();
}

beforeEach(() => {
  setLocale("es");
  localStorage.clear();
  dispatch.mockClear();
  settingsOpen = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setLocale("en");
});

it("says sync is not connected and opens Ajustes → Tu cuenta → Sincronizar tus computadores", async () => {
  await show(base);
  expect(text()).toBe("Sincronizar tus computadoresSin conectarConectar");
  await act(async () => host.querySelector<HTMLButtonElement>("[data-sidebar-sync-prompt] button")!.click());
  expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "accountSync" });
});

it("shows nothing once sync is connected, or where the sync screen does not answer", async () => {
  await show({ ...base, status: { state: "ok", lastOkAt: null }, account: { provider: "google", label: "edu@gmail.test" }, device: { id: "d", name: "omarchy" } });
  expect(host.querySelector("[data-sidebar-sync-prompt]")).toBeNull();
  await show(new Error("403"));
  expect(host.querySelector("[data-sidebar-sync-prompt]")).toBeNull();
});

it("hides on this computer when the person dismisses it, but always says when the provider signed this computer out", async () => {
  await show(base);
  await act(async () => host.querySelector<HTMLButtonElement>("[data-sidebar-sync-hide]")!.click());
  expect(host.querySelector("[data-sidebar-sync-prompt]")).toBeNull();
  act(() => root.unmount());
  root = createRoot(host);
  await show(base);
  expect(host.querySelector("[data-sidebar-sync-prompt]"), "still hidden after the app opens again").toBeNull();
  view = { ...base, status: { state: "signed-out" }, account: { provider: "github", label: "edu" } };
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await flush();
  expect(text(), "read again when the window comes back").toContain("Sesión de GitHub cerrada: vuelve a conectar");
  expect(host.querySelector("[data-sidebar-sync-hide]")).toBeNull();
});

it("names the bots that came twice from two computers until they are one, even when the person hid the prompt", async () => {
  localStorage.setItem("edubot.syncPrompt.hidden", "1");
  const duplicates = [{ name: "Edu", bots: [] }, { name: "Rugol", bots: [] }];
  await show({ ...base, status: { state: "ok", lastOkAt: null }, account: { provider: "google", label: "edu@gmail.test" }, device: { id: "d", name: "omarchy" }, duplicates });
  expect(text()).toBe("Sincronizar tus computadoresBots repetidos: Edu, RugolRevisar");
  expect(host.querySelector("[data-sidebar-sync-hide]")).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>("[data-sidebar-sync-prompt] button")!.click());
  expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "accountSync" });
});
