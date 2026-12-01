import { useState } from "react";

import type { AccountSyncDuplicate, AccountSyncMerged, AccountSyncView } from "../../shared/account-sync";
import { activeLocale, t } from "@/lib/i18n";
import { localizedRelativeTime } from "@/lib/relative-time";
import { api } from "@/state/store";
import { SettingRow, SettingsRows } from "./SettingsPrimitives";

const post = <T,>(path: string, body: unknown) => api<T>(`/api/account-sync${path}`, { method: "POST", body: JSON.stringify(body) });

/** One bot of a repeated name, as the person tells them apart: its conversations and when it was last used. */
export function duplicateLine(bot: AccountSyncDuplicate["bots"][number], now = Date.now()): string {
  const chats = t("accountSync.duplicateChats", { count: bot.chats });
  return bot.lastAt === null ? chats : `${chats} · ${t("accountSync.duplicateLast", { when: localizedRelativeTime(bot.lastAt, activeLocale(), now, "short") })}`;
}

/** Bots of one name from different computers: the person keeps one, with every conversation, memory and skill of the
 * others, or says they are different bots. */
export function AccountSyncDuplicates({ view, setView, onError }: { view: AccountSyncView; setView: (view: AccountSyncView) => void; onError: (error: unknown) => void }) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  if (!view.duplicates.length && !done) return null;
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try { await work(); } catch (error) { onError(error); } finally { setBusy(false); }
  };
  const merge = (group: AccountSyncDuplicate, keep: string) => run(async () => {
    const merged = await post<AccountSyncMerged>("/merge", { keep, merge: group.bots.map((bot) => bot.id).filter((id) => id !== keep) });
    setView(merged.view);
    setDone(t("accountSync.merged", { name: group.name.trim() }));
  });
  const apart = (group: AccountSyncDuplicate) => run(async () => {
    setView(await post<AccountSyncView>("/duplicates/dismiss", { ids: group.bots.map((bot) => bot.id) }));
  });
  return (
    <SettingsRows>
      {view.duplicates.map((group) => <DuplicateGroup key={group.bots.map((bot) => bot.id).join(" ")} group={group} busy={busy} onMerge={(keep) => void merge(group, keep)} onApart={() => void apart(group)} />)}
      {done && <SettingRow title={done}><span data-account-sync-merged="" /></SettingRow>}
    </SettingsRows>
  );
}

function DuplicateGroup({ group, busy, onMerge, onApart }: { group: AccountSyncDuplicate; busy: boolean; onMerge: (keep: string) => void; onApart: () => void }) {
  const [keep, setKeep] = useState(group.bots[0]!.id);
  const name = group.name.trim();
  return (
    <div data-account-sync-duplicate={name} className="contents">
      <SettingRow title={t("accountSync.duplicateTitle", { name, count: group.bots.length })} subtitle={t("accountSync.duplicateLine", { name })}>
        <span className="contents">
          <button type="button" className="ui-button" disabled={busy} onClick={onApart} data-account-sync-apart="">{t("accountSync.keepApart")}</button>
          <button type="button" className="ui-button ui-button-primary" disabled={busy} onClick={() => onMerge(keep)} data-account-sync-merge="">{t("accountSync.merge")}</button>
        </span>
      </SettingRow>
      {group.bots.map((bot) => (
        <SettingRow key={bot.id} title={bot.title ? `${bot.name} · ${bot.title}` : bot.name} subtitle={duplicateLine(bot)}>
          <label className="flex items-center gap-2 text-[13px] text-ink-secondary">
            <input type="radio" name={`keep-${group.bots[0]!.id}`} checked={keep === bot.id} disabled={busy} onChange={() => setKeep(bot.id)} data-account-sync-keep={bot.id} />
            {t("accountSync.keepThis")}
          </label>
        </SettingRow>
      ))}
    </div>
  );
}
