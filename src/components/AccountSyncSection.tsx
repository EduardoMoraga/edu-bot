import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Copy } from "lucide-react";

import { ACCOUNT_SYNC_PROVIDER_NAMES, type AccountSyncConnected, type AccountSyncErrorCode, type AccountSyncHandoffCheck, type AccountSyncHandoffComputers, type AccountSyncPoll, type AccountSyncProvider, type AccountSyncSignIn, type AccountSyncView } from "../../shared/account-sync";
import { openExternalLink } from "@/lib/app-links";
import { copyText } from "@/lib/copy-text";
import { activeLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { localizedRelativeTime } from "@/lib/relative-time";
import { api, ApiError } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { AccountSyncDuplicates } from "./AccountSyncDuplicates";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "./SettingsPrimitives";

const STATUS_REFRESH_MS = 30_000;
const ASK_POLL_MS = 2_000;

const named = (provider: AccountSyncProvider) => ({ provider: ACCOUNT_SYNC_PROVIDER_NAMES[provider] });

/** The person's own words for a refusal the server sent as `code`, about `provider`. */
export function accountSyncError(error: unknown, provider: AccountSyncProvider): string {
  const code = error instanceof ApiError && typeof error.body?.code === "string" ? error.body.code as AccountSyncErrorCode : "unexpected";
  return t(`accountSync.error.${code}` as LocaleKey, named(provider));
}

const post = <T,>(path: string, body: unknown = {}) => api<T>(`/api/account-sync${path}`, { method: "POST", body: JSON.stringify(body) });

/** Where sync stands, in one line of the person's language. */
export function accountSyncStatusLine(view: AccountSyncView, now = Date.now()): string {
  const status = view.status;
  const provider = named(view.account?.provider ?? "github");
  switch (status.state) {
    case "off": return t("accountSync.status.off");
    case "signed-out": return t("accountSync.status.signedOut", provider);
    case "key-needed": return t("accountSync.status.keyNeeded");
    case "ok": return status.lastOkAt === null ? t("accountSync.status.soon") : t("accountSync.status.ok", { when: localizedRelativeTime(status.lastOkAt, activeLocale(), now, "short") });
    case "offline": return t("accountSync.status.offline", { when: new Date(status.since).toLocaleTimeString(activeLocale(), { hour: "numeric", minute: "2-digit" }) });
    case "error": return t(`accountSync.error.${status.code}` as LocaleKey, provider);
  }
}

/** The view while the section is on screen, read again every half minute; null where account sync does not run. */
function useAccountSyncView() {
  const [view, setView] = useState<AccountSyncView | null | "none">(null);
  const read = useCallback(() => api<AccountSyncView>("/api/account-sync", { background: true }).then(setView, (error: unknown) => {
    if (error instanceof ApiError && (error.status === 404 || error.status === 403)) setView("none");
  }), []);
  useEffect(() => {
    void read();
    const timer = window.setInterval(() => void read(), STATUS_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [read]);
  return { view, setView, read };
}

/** Settings → Your account: this computer's bots, chats and the rest, in step with the person's other computers. */
export function AccountSyncSection() {
  const { view, setView, read } = useAccountSyncView();
  // Shown once: it lives only here, so it is gone when the section closes.
  const [phrase, setPhrase] = useState<string | null>(null);
  if (view === null || view === "none") return null;
  const connected = (answer: AccountSyncConnected) => { setView(answer.view); if (answer.phrase) setPhrase(answer.phrase); };
  const state = view.status.state;
  return (
    <SettingsGroup block="account-sync" label={t("accountSync.title")} description={t("accountSync.detail")}>
      {phrase
        ? <PhraseOnce phrase={phrase} onDone={() => setPhrase(null)} />
        : state === "off" || state === "signed-out"
          ? <ConnectRows view={view} onConnected={connected} />
          : <ConnectedRows view={view} setView={setView} reread={read} />}
    </SettingsGroup>
  );
}

function ErrorLine({ text }: { text: string | null }) {
  return text ? <p role="alert" data-account-sync-error="" className="px-4 text-[12px] leading-4 text-danger">{text}</p> : null;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" className="ui-button ui-button-sm" onClick={() => void copyText(text).then((done) => { setCopied(done === "copied"); window.setTimeout(() => setCopied(false), 1200); })}>
      <Copy size={14} aria-hidden="true" />{copied ? t("accountSync.copied") : label}
    </button>
  );
}

const PROVIDER_ROWS: Array<{ provider: AccountSyncProvider; title: LocaleKey; where: LocaleKey; connect: LocaleKey }> = [
  { provider: "google", title: "accountSync.googleTitle", where: "accountSync.googleWhere", connect: "accountSync.connectGoogle" },
  { provider: "github", title: "accountSync.connectTitle", where: "accountSync.githubWhere", connect: "accountSync.connect" },
];

/** One row per provider, Google first. A provider this build has no app for says so; GitHub still takes a pasted token. */
function ConnectRows({ view, onConnected }: { view: AccountSyncView; onConnected: (answer: AccountSyncConnected) => void }) {
  const [signIn, setSignIn] = useState<AccountSyncSignIn | null>(null);
  const [pasting, setPasting] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const run = (provider: AccountSyncProvider, work: () => Promise<void>) => { setBusy(true); setProblem(null); void work().catch((error: unknown) => setProblem(accountSyncError(error, provider))).finally(() => setBusy(false)); };
  const begin = (provider: AccountSyncProvider) => run(provider, async () => {
    const started = await post<AccountSyncSignIn>("/signin/start", { provider, language: activeLocale() });
    setSignIn(started);
    if (started.provider === "google") void openExternalLink(started.authUrl).catch(() => {});
  });
  const end = (text: string | null) => { setSignIn(null); setProblem(text); };
  const signedOut = view.status.state === "signed-out" ? view.account?.provider ?? null : null;
  return (
    <>
      <SettingsRows>
        {PROVIDER_ROWS.map(({ provider, title, where, connect }) => {
          const setUp = view.providers[provider];
          return (
            <div key={provider} className="contents" data-account-sync-provider={provider}>
              <SettingRow title={signedOut === provider ? t("accountSync.status.signedOut", named(provider)) : t(title)}
                subtitle={setUp ? t(where) : t("accountSync.notSetUp", named(provider))}>
                {setUp
                  ? <button type="button" className={provider === "google" ? "ui-button ui-button-primary" : "ui-button"} disabled={busy || signIn !== null}
                    data-account-sync-connect={provider} onClick={() => begin(provider)}>{t(connect)}</button>
                  : provider === "github" && !pasting && <button type="button" className="ui-button" onClick={() => setPasting(true)} data-account-sync-paste="">{t("accountSync.pasteToken")}</button>}
              </SettingRow>
              {provider === "google" && signIn?.provider === "google" && <GoogleWaiting signIn={signIn} onConnected={onConnected} onEnd={end} />}
              {provider === "github" && signIn?.provider === "github" && <DeviceCode code={signIn} onConnected={onConnected} onEnd={end} />}
            </div>
          );
        })}
        {pasting && (
          <form className="flex flex-col gap-2 px-4 py-3" onSubmit={(event) => { event.preventDefault(); run("github", async () => onConnected(await post<AccountSyncConnected>("/token", { token: token.trim() }))); }}>
            <label className="text-[13px] leading-[18px] text-ink" htmlFor="account-sync-token">{t("accountSync.tokenLabel")}</label>
            <input id="account-sync-token" type="password" autoComplete="off" spellCheck={false} value={token} onChange={(event) => setToken(event.target.value)}
              className="h-8 rounded-lg border border-hairline bg-inset px-3 font-mono text-[13px] text-ink focus-visible:border-focus focus-visible:outline-none" />
            <p className="text-[12px] leading-4 text-ink-secondary">{t("accountSync.tokenHint")}</p>
            <div className="flex gap-2">
              <button type="submit" className="ui-button ui-button-primary" disabled={busy || !token.trim()}>{t("accountSync.tokenConnect")}</button>
              <button type="button" className="ui-button" onClick={() => { setPasting(false); setToken(""); }}>{t("accountSync.cancel")}</button>
            </div>
          </form>
        )}
      </SettingsRows>
      <ErrorLine text={problem} />
    </>
  );
}

const SIGN_IN_ENDS: Record<AccountSyncProvider, Record<"denied" | "expired", LocaleKey>> = {
  google: { denied: "accountSync.googleDenied", expired: "accountSync.googleExpired" },
  github: { denied: "accountSync.codeDenied", expired: "accountSync.codeExpired" },
};

/** Asks the server about a sign-in at the interval it gives, until the provider signs this computer in, says no or runs
 * out. */
function useSignInPoll(signIn: AccountSyncSignIn, onConnected: (answer: AccountSyncConnected) => void, onEnd: (problem: string | null) => void) {
  const ends = useRef({ onConnected, onEnd });
  ends.current = { onConnected, onEnd };
  useEffect(() => {
    let live = true;
    let timer = 0;
    const poll = (wait: number) => {
      timer = window.setTimeout(() => void post<AccountSyncPoll>("/signin/poll").then((answer) => {
        if (!live) return;
        if (answer.state === "pending") poll(answer.interval);
        else if (answer.state === "connected") ends.current.onConnected(answer);
        else ends.current.onEnd(t(SIGN_IN_ENDS[signIn.provider][answer.state]));
      }, (error: unknown) => { if (live) ends.current.onEnd(accountSyncError(error, signIn.provider)); }), wait);
    };
    poll(signIn.interval);
    return () => { live = false; window.clearTimeout(timer); };
  }, [signIn]);
}

/** Google's page is open in the system browser; the panel moves on once Google sends the browser back. */
function GoogleWaiting({ signIn, onConnected, onEnd }: { signIn: Extract<AccountSyncSignIn, { provider: "google" }>; onConnected: (answer: AccountSyncConnected) => void; onEnd: (problem: string | null) => void }) {
  useSignInPoll(signIn, onConnected, onEnd);
  return (
    <div data-account-sync-google="" className="flex flex-wrap items-center gap-3 px-4 py-3">
      <p className="text-[13px] leading-[18px] text-ink" aria-live="polite">{t("accountSync.googleWaiting")}</p>
      <a href={signIn.authUrl} target="_blank" rel="noreferrer" className="ui-button ui-button-sm">{t("accountSync.googleOpenAgain")}<ArrowUpRight size={14} aria-hidden="true" /></a>
      <button type="button" className="ui-button ui-button-sm" data-account-sync-cancel="" onClick={() => { void post("/signin/cancel").catch(() => {}); onEnd(null); }}>{t("accountSync.cancel")}</button>
    </div>
  );
}

/** GitHub's code, typed on github.com. */
function DeviceCode({ code, onConnected, onEnd }: { code: Extract<AccountSyncSignIn, { provider: "github" }>; onConnected: (answer: AccountSyncConnected) => void; onEnd: (problem: string | null) => void }) {
  useSignInPoll(code, onConnected, onEnd);
  return (
    <div data-account-sync-code="" className="flex flex-col gap-3 px-4 py-4">
      <p className="text-[13px] leading-[18px] text-ink-secondary">{t("accountSync.codeLine")}</p>
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-mono text-[20px] font-semibold leading-7 tracking-[0.12em] text-ink tabular-nums" aria-label={code.userCode.split("").join(" ")}>{code.userCode}</span>
        <CopyButton text={code.userCode} label={t("accountSync.copyCode")} />
        <a href={code.verificationUri} target="_blank" rel="noreferrer" className="ui-button ui-button-sm">{t("accountSync.openGitHub")}<ArrowUpRight size={14} aria-hidden="true" /></a>
      </div>
      <p className="text-[12px] leading-4 text-ink-tertiary" aria-live="polite">{t("accountSync.waitingGitHub")}</p>
    </div>
  );
}

function PhraseOnce({ phrase, onDone }: { phrase: string; onDone: () => void }) {
  return (
    <SettingsRows>
      <div data-account-sync-phrase="" className="flex flex-col gap-3 px-4 py-4">
        <div className="text-[14px] leading-5 text-ink">{t("accountSync.phraseTitle")}</div>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(4.5rem,1fr))] gap-2 font-mono text-[15px] leading-[22px] text-ink" dir="ltr">
          {phrase.split("-").map((group, at) => <span key={at} className="rounded-lg bg-inset px-2 py-1 text-center">{group}</span>)}
        </div>
        <p className="text-[13px] leading-[18px] text-ink-secondary">{t("accountSync.phraseKeep")}</p>
        <div className="flex flex-wrap gap-2">
          <CopyButton text={phrase} label={t("accountSync.copyPhrase")} />
          <button type="button" className="ui-button ui-button-primary" onClick={onDone} data-account-sync-saved="">{t("accountSync.phraseDone")}</button>
        </div>
      </div>
    </SettingsRows>
  );
}

function ConnectedRows({ view, setView, reread }: { view: AccountSyncView; setView: (view: AccountSyncView) => void; reread: () => Promise<void> }) {
  const bots = useStoreSelector((state) => state.bots);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [, tick] = useState(0);
  useEffect(() => { const timer = window.setInterval(() => tick((n) => n + 1), STATUS_REFRESH_MS); return () => window.clearInterval(timer); }, []);
  const provider = view.account?.provider ?? "github";
  const act = (path: string, body: unknown = {}) => { setBusy(true); setProblem(null); void post<AccountSyncView>(path, body).then(setView, (error: unknown) => setProblem(accountSyncError(error, provider))).finally(() => setBusy(false)); };
  const policy = view.policy;
  const chatsFrom = (botId: string, on: boolean) => act("/policy", { work: policy.work, chatsFromHere: on ? [...policy.chatsFromHere, botId] : policy.chatsFromHere.filter((id) => id !== botId) });
  const keyNeeded = view.status.state === "key-needed";
  return (
    <>
      <SettingsRows>
        <SettingRow title={t(provider === "google" ? "accountSync.connectedGoogle" : "accountSync.connectedGitHub", { label: view.account?.label ?? "" })} message={leaving ? t("accountSync.disconnectLine") : undefined}>
          {leaving
            ? <span className="contents">
              <button type="button" className="ui-button" onClick={() => setLeaving(false)} autoFocus>{t("accountSync.cancel")}</button>
              <button type="button" data-danger="" className="ui-button" disabled={busy} onClick={() => { setLeaving(false); act("/disconnect"); }} data-account-sync-disconnect="">{t("accountSync.disconnect")}</button>
            </span>
            : <button type="button" data-danger="" className="settings-quiet cursor-pointer" onClick={() => setLeaving(true)}>{t("accountSync.disconnectShort")}</button>}
        </SettingRow>
        <SettingRow title={t("accountSync.statusTitle")} subtitle={<span data-account-sync-status={view.status.state} aria-live="polite">{accountSyncStatusLine(view)}</span>}>
          {!keyNeeded && <button type="button" className="ui-button" disabled={busy} onClick={() => act("/sync-now")} data-account-sync-now="">{busy ? t("accountSync.syncing") : t("accountSync.syncNow")}</button>}
        </SettingRow>
        {view.keyAsks.map((ask) => (
          <SettingRow key={ask.id} title={t("accountSync.askLine", { name: ask.name })}>
            <span data-account-sync-ask={ask.id} className="contents">
              <button type="button" className="ui-button" disabled={busy} onClick={() => act("/handoff/answer", { id: ask.id, give: false })}>{t("accountSync.askRefuse")}</button>
              <button type="button" className="ui-button ui-button-primary" disabled={busy} onClick={() => act("/handoff/answer", { id: ask.id, give: true })}>{t("accountSync.askGive")}</button>
            </span>
          </SettingRow>
        ))}
      </SettingsRows>
      <AccountSyncDuplicates view={view} setView={setView} onError={(error) => setProblem(accountSyncError(error, provider))} />
      {keyNeeded && <KeyNeeded view={view} setView={setView} reread={reread} />}
      <SettingsRows>
        <SettingRow title={t("accountSync.work")} subtitle={t("accountSync.workHelp")}>
          <Switch checked={policy.work} disabled={busy} aria-label={t("accountSync.work")} onClick={() => act("/policy", { work: !policy.work, chatsFromHere: policy.chatsFromHere })} data-account-sync-work="" />
        </SettingRow>
        {policy.work && bots.map((bot) => (
          <SettingRow key={bot.id} title={bot.name} subtitle={t("accountSync.chatsFromHere")}>
            <Switch checked={policy.chatsFromHere.includes(bot.id)} disabled={busy} aria-label={t("accountSync.chatsFromHereFor", { name: bot.name })}
              onClick={() => chatsFrom(bot.id, !policy.chatsFromHere.includes(bot.id))} />
          </SettingRow>
        ))}
      </SettingsRows>
      {view.notices.length > 0 && (
        <SettingsRows>
          {view.notices.map((notice) => (
            <SettingRow key={notice.id} title={t("accountSync.notice", { name: notice.name, device: notice.device })}
              subtitle={localizedRelativeTime(notice.at, activeLocale())}>
              <button type="button" className="ui-button ui-button-sm" disabled={busy} onClick={() => act("/notices/dismiss", { id: notice.id })}>{t("accountSync.dismiss")}</button>
            </SettingRow>
          ))}
        </SettingsRows>
      )}
      <ErrorLine text={problem} />
    </>
  );
}

/** The two ways to get the key: the recovery phrase, or a yes on one of the person's computers that holds it. */
function KeyNeeded({ view, setView, reread }: { view: AccountSyncView; setView: (view: AccountSyncView) => void; reread: () => Promise<void> }) {
  const [phrase, setPhrase] = useState("");
  const [computers, setComputers] = useState<AccountSyncHandoffComputers["computers"]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const asking = view.asking;
  const provider = view.account?.provider ?? "github";
  useEffect(() => {
    let live = true;
    void api<AccountSyncHandoffComputers>("/api/account-sync/handoff").then((answer) => { if (live) setComputers(answer.computers); }, () => {});
    return () => { live = false; };
  }, []);
  useEffect(() => {
    if (!asking) return;
    let live = true;
    const timer = window.setInterval(() => void post<AccountSyncHandoffCheck>("/handoff/check").then((answer) => {
      if (!live || answer.state === "waiting") return;
      setView(answer.view);
      if (answer.state !== "got") setProblem(t(answer.state === "denied" ? "accountSync.askDenied" : "accountSync.askExpired", { name: asking.name }));
    }, (error: unknown) => { if (live) { setProblem(accountSyncError(error, provider)); void reread(); } }), ASK_POLL_MS);
    return () => { live = false; window.clearInterval(timer); };
  }, [asking, setView, reread]);
  const act = (work: () => Promise<AccountSyncView>) => { setBusy(true); setProblem(null); void work().then(setView, (error: unknown) => setProblem(accountSyncError(error, provider))).finally(() => setBusy(false)); };
  return (
    <>
      <SettingsRows>
        <form className="flex flex-col gap-2 px-4 py-3" data-account-sync-key="" onSubmit={(event) => { event.preventDefault(); act(() => post<AccountSyncView>("/key", { phrase })); }}>
          <p className="text-[13px] leading-[18px] text-ink-secondary">{t("accountSync.keyNeededLine")}</p>
          <label className="mt-1 text-[13px] leading-[18px] text-ink" htmlFor="account-sync-phrase">{t("accountSync.phraseLabel")}</label>
          <input id="account-sync-phrase" autoComplete="off" spellCheck={false} dir="ltr" value={phrase} onChange={(event) => setPhrase(event.target.value)}
            className="h-8 rounded-lg border border-hairline bg-inset px-3 font-mono text-[13px] text-ink focus-visible:border-focus focus-visible:outline-none" />
          <div className="flex flex-wrap gap-2">
            <button type="submit" className="ui-button ui-button-primary" disabled={busy || !phrase.trim()}>{t("accountSync.usePhrase")}</button>
            {!asking && computers.map((computer) => (
              <button key={computer.id} type="button" className="ui-button" disabled={busy} data-account-sync-ask-from={computer.id}
                onClick={() => act(() => post<AccountSyncView>("/handoff/ask", { computer: computer.id }))}>{t("accountSync.askFrom", { name: computer.name })}</button>
            ))}
          </div>
          {asking && <p className="text-[12px] leading-4 text-ink-secondary" aria-live="polite" data-account-sync-asking="">{t("accountSync.asking", { name: asking.name })}</p>}
        </form>
      </SettingsRows>
      <ErrorLine text={problem} />
    </>
  );
}
