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
vi.mock("@/lib/app-links", () => ({ openExternalLink: vi.fn(async () => {}) }));

const { AccountSyncSection, accountSyncStatusLine } = await import("./AccountSyncSection");
const { copyText } = await import("@/lib/copy-text");
const { openExternalLink } = await import("@/lib/app-links");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

const PHRASE = "MYXR-ZB09-TPCW-H4DK-93JP-PA3C-2ZND-Y1QX-7K3M-PA2B-K9WE-H4TT-9QZC-AB12";
const base: AccountSyncView = { status: { state: "off" }, account: null, device: null, policy: { work: false, chatsFromHere: [] }, providers: { google: true, github: true }, devices: [], notices: [], duplicates: [], keyAsks: [], asking: null };
const connected = (over: Partial<AccountSyncView> = {}): AccountSyncView => ({ ...base, status: { state: "ok", lastOkAt: Date.now() - 2 * 60_000 }, account: { provider: "github", label: "edu" }, device: { id: "d-here", name: "omarchy" }, ...over });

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
    await show({ ...base, providers: { google: true, github: false } });
    expect(text()).toContain("Entrar con GitHub todavía no está configurado en este Edu Bot.");
    expect(button("Continuar con GitHub")).toBeUndefined();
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
    answer = (path) => (path.endsWith("/signin/start") ? { provider: "github", userCode: "ABCD-1234", verificationUri: "https://github.com/login/device", expiresAt: Date.now() + 900_000, interval: 5000 } : { state: "pending", interval: 10_000 });
    await act(async () => button("Continuar con GitHub").click());
    await flush();
    expect(host.querySelector("[data-account-sync-code]")?.textContent).toContain("ABCD-1234");
    expect(host.querySelector<HTMLAnchorElement>("[data-account-sync-code] a")!.href).toBe("https://github.com/login/device");
    expect(calls.find((call) => call.path.endsWith("/signin/start"))?.body).toEqual({ provider: "github", language: "es" });
    const polls = () => calls.filter((call) => call.path.endsWith("/signin/poll")).length;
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

describe("Cuenta: Google", () => {
  it("offers Google first, then GitHub, and says in one line each one that is not set up", async () => {
    await show(base);
    expect([...host.querySelectorAll("[data-account-sync-connect]")].map((one) => one.textContent)).toEqual(["Continuar con Google", "Continuar con GitHub"]);
    expect(button("Continuar con Google").className).toContain("ui-button-primary");
    expect(text()).toContain("Una carpeta oculta en tu Google Drive que solo ve Edu Bot.");
    act(() => root.unmount());
    root = createRoot(host);
    await show({ ...base, providers: { google: false, github: false } });
    expect(text()).toContain("Entrar con Google todavía no está configurado en este Edu Bot.");
    expect(text()).toContain("Entrar con GitHub todavía no está configurado en este Edu Bot.");
    expect(host.querySelector("[data-account-sync-connect]")).toBeNull();
    expect(button("Pegar un token"), "GitHub keeps the pasted token").toBeDefined();
  });

  it("opens Google's page in the browser, says to finish there, and moves on by itself once Google sends it back", async () => {
    vi.useFakeTimers();
    await show(base);
    const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?client_id=edu";
    answer = (path) => (path.endsWith("/signin/start") ? { provider: "google", authUrl, expiresAt: Date.now() + 300_000, interval: 1000 } : { state: "pending", interval: 1000 });
    await act(async () => button("Continuar con Google").click());
    await flush();
    expect(calls.at(-1)).toEqual({ path: "/api/account-sync/signin/start", body: { provider: "google", language: "es" } });
    expect(openExternalLink).toHaveBeenCalledWith(authUrl);
    expect(host.querySelector("[data-account-sync-google]")?.textContent).toContain("Termina en tu navegador…");
    expect(host.querySelector<HTMLAnchorElement>("[data-account-sync-google] a")!.href, "the link is shown too").toBe(authUrl);
    expect(button("Continuar con GitHub").disabled).toBe(true);
    await act(async () => { vi.advanceTimersByTime(1000); });
    await flush();
    answer = () => ({ state: "connected", view: connected({ account: { provider: "google", label: "edu@gmail.com" } }), phrase: PHRASE });
    await act(async () => { vi.advanceTimersByTime(1000); });
    await flush();
    expect(host.querySelector("[data-account-sync-phrase]")).not.toBeNull();
    await act(async () => button("Ya la guardé").click());
    expect(text()).toContain("Conectado con Google como edu@gmail.com");
  });

  it("stops waiting for Google on Cancelar", async () => {
    await show(base);
    answer = (path) => (path.endsWith("/signin/start") ? { provider: "google", authUrl: "https://accounts.google.com/o/oauth2/v2/auth", expiresAt: Date.now() + 300_000, interval: 60_000 } : base);
    await act(async () => button("Continuar con Google").click());
    await flush();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-account-sync-cancel]")!.click());
    await flush();
    expect(calls.at(-1)?.path).toBe("/api/account-sync/signin/cancel");
    expect(host.querySelector("[data-account-sync-google]")).toBeNull();
    expect(button("Continuar con Google").disabled).toBe(false);
  });
});

describe("Cuenta: the status line, in the person's language", () => {
  it("says each state in Spanish, never the server's English", () => {
    const now = Date.now();
    expect(accountSyncStatusLine(connected({ status: { state: "ok", lastOkAt: now - 2 * 60_000 } }), now)).toBe("Sincronizado hace 2 min");
    expect(accountSyncStatusLine(connected({ status: { state: "offline", since: new Date(2026, 10, 29, 14, 5).getTime() } }), now)).toMatch(/^Sin conexión desde 14:05/u);
    expect(accountSyncStatusLine(connected({ status: { state: "key-needed" } }), now)).toBe("Falta la llave");
    expect(accountSyncStatusLine(connected({ status: { state: "signed-out" } }), now)).toBe("Sesión de GitHub cerrada: vuelve a conectar");
    expect(accountSyncStatusLine(connected({ status: { state: "signed-out" }, account: { provider: "google", label: "edu@gmail.com" } }), now)).toBe("Sesión de Google cerrada: vuelve a conectar");
    const error = accountSyncStatusLine(connected({ status: { state: "error", code: "rate-limited", message: "GitHub asked Edu Bot to wait before syncing again." } }), now);
    expect(error).toBe("GitHub pidió esperar. Edu Bot vuelve a sincronizar más tarde, solo.");
  });

  it("syncs now, and shows a refusal by its code in Spanish", async () => {
    await show(connected());
    answer = () => { throw new ApiError("Google cannot be reached from this computer.", 503, { error: "Google cannot be reached from this computer.", code: "offline" }); };
    await act(async () => button("Sincronizar ahora").click());
    await flush();
    expect(host.querySelector("[data-account-sync-error]")?.textContent, "the provider it is connected with").toBe("No se puede llegar a GitHub ahora. Edu Bot vuelve a intentarlo solo.");
    expect(text()).not.toContain("cannot be reached");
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
    expect(text()).toContain("¿Es un computador del trabajo?");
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
    expect(button("Continuar con GitHub")).toBeDefined();
  });
});

describe("Cuenta: the same bot from two computers", () => {
  const rugol = { name: "Rugol", bots: [{ id: "r-mini", name: "Rugol", chats: 3, lastAt: Date.now() - 60_000 }, { id: "r-mac", name: "Rugol", chats: 1, lastAt: null }] };

  it("makes them one, keeping the bot the person picks", async () => {
    await show(connected({ duplicates: [rugol] }));
    expect(text()).toContain("Rugol está 2 veces");
    expect(text()).toContain("Cada computador tenía su propio Rugol.");
    expect(text()).toContain("Conversaciones: 3 · usado");
    expect(text()).toContain("Conversaciones: 1");
    await act(async () => host.querySelector<HTMLInputElement>("[data-account-sync-keep='r-mac']")!.click());
    answer = () => ({ view: connected(), chats: 3, memory: 1, skills: 0, routines: 0, rooms: 0 });
    await act(async () => button("Unir en uno").click());
    await flush();
    expect(calls.at(-1)).toEqual({ path: "/api/account-sync/merge", body: { keep: "r-mac", merge: ["r-mini"] } });
    expect(text()).toContain("Rugol ya es un solo bot.");
    expect(text()).not.toContain("Rugol está 2 veces");
  });

  it("keeps them apart when the person says they are different", async () => {
    await show(connected({ duplicates: [rugol] }));
    answer = () => connected();
    await act(async () => button("Son distintos").click());
    await flush();
    expect(calls.at(-1)).toEqual({ path: "/api/account-sync/duplicates/dismiss", body: { ids: ["r-mini", "r-mac"] } });
    expect(text()).not.toContain("Rugol está 2 veces");
  });
});
