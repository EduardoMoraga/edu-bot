// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AccountSyncView } from "../../shared/account-sync";
import { setLocale } from "@/lib/i18n";

const calls: Array<{ path: string; body?: unknown }> = [];
let answer: (path: string, body: unknown) => unknown = () => ({});

class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly body?: Record<string, unknown>) { super(message); }
}
vi.mock("@/state/store", () => ({
  ApiError,
  api: async (path: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, body });
    return answer(path, body);
  },
}));
vi.mock("@/state/store-select", () => ({ useStoreSelector: (pick: (state: unknown) => unknown) => pick({ bots: [{ id: "b1", name: "Ventas" }, { id: "b2", name: "Soporte" }] }) }));
vi.mock("@/lib/copy-text", () => ({ copyText: vi.fn(async () => "copied") }));

const { AccountSyncSection, accountSyncStatusLine } = await import("./AccountSyncSection");
const { copyText } = await import("@/lib/copy-text");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

const PHRASE = "MYXR-ZB09-TPCW-H4DK-93JP-PA3C-2ZND-Y1QX-7K3M-PA2B-K9WE-H4TT-9QZC-AB12";
const base: AccountSyncView = { status: { state: "off" }, login: null, device: null, policy: { work: false, chatsFromHere: [] }, deviceSignIn: true, devices: [], notices: [], keyAsks: [], asking: null };
const connected = (over: Partial<AccountSyncView> = {}): AccountSyncView => ({ ...base, status: { state: "ok", lastOkAt: Date.now() - 2 * 60_000 }, login: "edu", device: { id: "d-here", name: "omarchy" }, ...over });

const text = () => host.textContent ?? "";
const button = (label: string) => [...host.querySelectorAll("button")].find((one) => one.textContent?.trim() === label)!;
const flush = () => act(async () => { for (let at = 0; at < 5; at++) await Promise.resolve(); });

async function show(view: AccountSyncView) {
  answer = (path) => (path === "/api/account-sync" ? view : path === "/api/account-sync/handoff" ? { computers: [] } : view);
  act(() => root.render(createElement(AccountSyncSection)));
  await flush();
}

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
  vi.useRealTimers();
  setLocale("en");
});

describe("Cuenta: connecting", () => {
  it("says in one line that GitHub sign-in is not set up, offers a pasted token, and shows the phrase once, in groups", async () => {
    await show({ ...base, deviceSignIn: false });
    expect(text()).toContain("Entrar con GitHub todavía no está configurado en este Edu Bot.");
    expect(button("Conectar con GitHub")).toBeUndefined();
    await act(async () => button("Pegar un token").click());
    const field = host.querySelector<HTMLInputElement>("#account-sync-token")!;
    expect(field.type).toBe("password");
    answer = () => ({ state: "connected", view: connected({ status: { state: "ok", lastOkAt: null } }), phrase: PHRASE });
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "github_pat_x");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector("form")!.requestSubmit());
    await flush();
    expect(calls.at(-1)).toEqual({ path: "/api/account-sync/token", body: { token: "github_pat_x" } });
    const groups = [...host.querySelectorAll("[data-account-sync-phrase] .font-mono span")].map((one) => one.textContent);
    expect(groups).toEqual(PHRASE.split("-"));
    expect(text()).toContain("Guárdala en un lugar seguro. Sin ella, otro computador no puede leer tus datos.");
    await act(async () => button("Copiar frase").click());
    expect(copyText).toHaveBeenCalledWith(PHRASE);

    await act(async () => button("Ya la guardé").click());
    expect(text()).not.toContain(PHRASE.split("-")[0]);
    act(() => root.unmount());
    root = createRoot(host);
    await show(connected());
    expect(host.querySelector("[data-account-sync-phrase]"), "never again once the section closed").toBeNull();
  });

  it("shows GitHub's code big, with copy and the link, and asks again at the interval GitHub gives", async () => {
    vi.useFakeTimers();
    await show(base);
    answer = (path) => (path.endsWith("/github/start") ? { userCode: "ABCD-1234", verificationUri: "https://github.com/login/device", expiresAt: Date.now() + 900_000, interval: 5000 } : { state: "pending", interval: 10_000 });
    await act(async () => button("Conectar con GitHub").click());
    await flush();
    expect(host.querySelector("[data-account-sync-code]")?.textContent).toContain("ABCD-1234");
    expect(host.querySelector<HTMLAnchorElement>("[data-account-sync-code] a")!.href).toBe("https://github.com/login/device");
    const polls = () => calls.filter((call) => call.path.endsWith("/github/poll")).length;
    await act(async () => { vi.advanceTimersByTime(4999); });
    expect(polls()).toBe(0);
    await act(async () => { vi.advanceTimersByTime(1); });
    await flush();
    expect(polls()).toBe(1);
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(polls(), "slow_down: GitHub's new interval").toBe(1);
    answer = () => ({ state: "connected", view: connected(), phrase: PHRASE });
    await act(async () => { vi.advanceTimersByTime(5000); });
    await flush();
    expect(host.querySelector("[data-account-sync-phrase]")).not.toBeNull();
  });
});

describe("Cuenta: the status line, in the person's language", () => {
  it("says each state in Spanish, never the server's English", () => {
    const now = Date.now();
    expect(accountSyncStatusLine(connected({ status: { state: "ok", lastOkAt: now - 2 * 60_000 } }), now)).toBe("Sincronizado hace 2 min");
    expect(accountSyncStatusLine(connected({ status: { state: "offline", since: new Date(2026, 10, 29, 14, 5).getTime() } }), now)).toMatch(/^Sin conexión desde 14:05/u);
    expect(accountSyncStatusLine(connected({ status: { state: "key-needed" } }), now)).toBe("Falta la llave");
    expect(accountSyncStatusLine(connected({ status: { state: "signed-out" } }), now)).toBe("Sesión de GitHub cerrada: vuelve a conectar");
    const error = accountSyncStatusLine(connected({ status: { state: "error", code: "rate-limited", message: "GitHub asked Edu Bot to wait before syncing again." } }), now);
    expect(error).toBe("GitHub pidió esperar. Edu Bot vuelve a sincronizar más tarde, solo.");
  });

  it("syncs now, and shows a refusal by its code in Spanish", async () => {
    await show(connected());
    answer = () => { throw new ApiError("Connect with GitHub first.", 409, { error: "Connect with GitHub first.", code: "connect-first" }); };
    await act(async () => button("Sincronizar ahora").click());
    await flush();
    expect(host.querySelector("[data-account-sync-error]")?.textContent).toBe("Conecta con GitHub primero.");
    expect(text()).not.toContain("Connect with GitHub first.");
  });
});

describe("Cuenta: the key", () => {
  it("takes the phrase, or asks one of the person's computers for the key and waits for the yes there", async () => {
    vi.useFakeTimers();
    const needed = connected({ status: { state: "key-needed" } });
    answer = (path) => (path === "/api/account-sync/handoff" ? { computers: [{ id: "macbook.tail1234.ts.net", name: "MacBook" }] } : needed);
    act(() => root.render(createElement(AccountSyncSection)));
    await flush();
    expect(text()).toContain("Falta la llave");
    expect(host.querySelector("#account-sync-phrase")).not.toBeNull();
    answer = () => connected({ status: { state: "key-needed" }, asking: { name: "MacBook", expiresAt: Date.now() + 300_000 } });
    await act(async () => button("Pedirla a MacBook").click());
    await flush();
    expect(calls.at(-1)).toEqual({ path: "/api/account-sync/handoff/ask", body: { computer: "macbook.tail1234.ts.net" } });
    expect(host.querySelector("[data-account-sync-asking]")?.textContent).toBe("Acepta en MacBook para recibir la llave aquí…");
    answer = () => ({ state: "got", view: connected({ status: { state: "ok", lastOkAt: null } }) });
    await act(async () => { vi.advanceTimersByTime(2000); });
    await flush();
    expect(text()).toContain("Conectado. La primera sincronización empieza pronto.");
  });

  it("asks on the computer that holds the key, and gives it only on a yes", async () => {
    await show(connected({ keyAsks: [{ id: "ask-1", name: "MacBook", expiresAt: Date.now() + 300_000 }] }));
    expect(text()).toContain("MacBook pide la llave de sincronización. ¿Dársela?");
    answer = () => connected();
    await act(async () => button("Dar la llave").click());
    await flush();
    expect(calls.at(-1)).toEqual({ path: "/api/account-sync/handoff/answer", body: { id: "ask-1", give: true } });
  });
});

describe("Cuenta: a work computer, notices and disconnecting", () => {
  it("shows the per-bot chats switch only on a work computer", async () => {
    await show(connected());
    expect(text()).toContain("¿Es una computadora del trabajo?");
    expect(text()).not.toContain("Sincronizar chats desde este computador");
    answer = () => connected({ policy: { work: true, chatsFromHere: [] } });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-account-sync-work]")!.click());
    await flush();
    expect(calls.at(-1)).toEqual({ path: "/api/account-sync/policy", body: { work: true, chatsFromHere: [] } });
    const chats = host.querySelector<HTMLButtonElement>("[aria-label='Sincronizar los chats de Ventas desde este computador']")!;
    answer = () => connected({ policy: { work: true, chatsFromHere: ["b1"] } });
    await act(async () => chats.click());
    await flush();
    expect(calls.at(-1)).toEqual({ path: "/api/account-sync/policy", body: { work: true, chatsFromHere: ["b1"] } });
  });

  it("lists the (desde X) copies and dismisses one", async () => {
    await show(connected({ notices: [{ id: "bot:copy-1", name: "Ventas", device: "omarchy", at: Date.now() }] }));
    expect(text()).toContain("Ventas cambió en dos computadores a la vez. La versión de este computador quedó como «Ventas (desde omarchy)».");
    answer = () => connected();
    await act(async () => button("Descartar").click());
    await flush();
    expect(calls.at(-1)).toEqual({ path: "/api/account-sync/notices/dismiss", body: { id: "bot:copy-1" } });
    expect(text()).not.toContain("cambió en dos computadores");
  });

  it("disconnects after one line that says local data stays", async () => {
    await show(connected());
    await act(async () => button("Desconectar…").click());
    expect(text()).toContain("Este computador deja de sincronizar. Tus bots, chats y todo lo demás se quedan aquí.");
    answer = () => base;
    await act(async () => host.querySelector<HTMLButtonElement>("[data-account-sync-disconnect]")!.click());
    await flush();
    expect(calls.at(-1)).toEqual({ path: "/api/account-sync/disconnect", body: {} });
    expect(button("Conectar con GitHub")).toBeDefined();
  });
});
