import { RefreshCw, X } from "lucide-react";
import { useEffect, useState } from "react";

import { ACCOUNT_SYNC_PROVIDER_NAMES, type AccountSyncView } from "../../shared/account-sync";
import { cn } from "@/lib/cn";
import { pageIsThisComputer } from "@/lib/companion-bridge";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";

const HIDDEN_KEY = "edubot.syncPrompt.hidden";

function hiddenHere(): boolean {
  try { return localStorage.getItem(HIDDEN_KEY) === "1"; } catch { return false; }
}

function hideHere(): void {
  try { localStorage.setItem(HIDDEN_KEY, "1"); } catch { /* the row hides for this session only */ }
}

/** What the sidebar says about account sync: "not connected" until it is (the person may hide it), "signed out" whenever
 * the provider signed this computer out (never hidden: sync has stopped), the bots that came twice from two computers
 * while they wait to be made one, and nothing otherwise. */
export function syncPromptLine(view: AccountSyncView | null, hidden: boolean): string | null {
  if (!view) return null;
  if (view.duplicates?.length) return t("accountSync.sidebarDuplicates", { names: view.duplicates.map((group) => group.name.trim()).join(", ") });
  if (view.status.state === "signed-out") return t("accountSync.status.signedOut", { provider: ACCOUNT_SYNC_PROVIDER_NAMES[view.account?.provider ?? "github"] });
  return view.status.state === "off" && !hidden ? t("accountSync.status.off") : null;
}

/** The row at the top of the sidebar that opens Settings → Account → Sync your computers, on the computer the app runs on. */
export function SidebarSyncPrompt({ icons, onOpened }: { icons: boolean; onOpened?: () => void }) {
  const dispatch = useStoreDispatch();
  const settingsOpen = useStoreSelector((state) => state.appSettingsOpen);
  const [view, setView] = useState<AccountSyncView | null>(null);
  const [hidden, setHidden] = useState(hiddenHere);

  useEffect(() => {
    if (settingsOpen || !pageIsThisComputer()) return;
    let live = true;
    const read = () => void api<AccountSyncView>("/api/account-sync", { background: true }).then((next) => { if (live) setView(next); }, () => { if (live) setView(null); });
    read();
    window.addEventListener("focus", read);
    return () => { live = false; window.removeEventListener("focus", read); };
  }, [settingsOpen]);

  const line = syncPromptLine(view, hidden);
  if (!line) return null;
  const title = t("accountSync.title");
  const open = () => {
    dispatch({ type: "toggleAppSettings", open: true, section: "accountSync" });
    onOpened?.();
  };

  if (icons) {
    return (
      <button type="button" data-sidebar-sync-prompt="" aria-label={`${title}: ${line}`} title={`${title}: ${line}`} onClick={open}
        className="relative mx-auto mb-1 flex size-[46px] shrink-0 items-center justify-center rounded-xl text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
        <RefreshCw size={20} aria-hidden="true" />
        <span aria-hidden="true" className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full border-2 border-panel bg-warning" />
      </button>
    );
  }
  const repeated = Boolean(view?.duplicates?.length);
  const stays = view?.status.state === "signed-out" || repeated;
  return (
    <div className="px-3 pb-1" data-sidebar-sync-prompt="">
      <div className="group/sync flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-raised/60">
        <button type="button" onClick={open} className="flex min-w-0 flex-1 items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/60 rounded-md">
          <span className="grid size-8 shrink-0 place-items-center rounded-full bg-raised text-ink-secondary"><RefreshCw size={16} aria-hidden="true" /></span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] font-medium leading-5 text-ink">{title}</span>
            <span className={cn("block truncate text-[12px] leading-4", stays ? "text-warning" : "text-ink-secondary")}>{line}</span>
          </span>
          <span className="shrink-0 rounded-full bg-ink px-2.5 py-0.5 text-[12px] font-medium leading-5 text-panel">{t(repeated ? "accountSync.sidebarMerge" : "accountSync.tokenConnect")}</span>
        </button>
        {!stays && <button type="button" data-sidebar-sync-hide="" aria-label={t("accountSync.dismiss")} title={t("accountSync.dismiss")}
          onClick={() => { hideHere(); setHidden(true); }}
          className="grid size-6 shrink-0 place-items-center rounded-full text-ink-tertiary opacity-0 hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover/sync:opacity-100 touch:opacity-100">
          <X size={14} aria-hidden="true" />
        </button>}
      </div>
    </div>
  );
}
