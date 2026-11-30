import { useEffect, useId, useState, type ReactNode } from "react";

import type { AccountSyncView } from "../../shared/account-sync";
import { pageIsThisComputer } from "@/lib/companion-bridge";
import { t } from "@/lib/i18n";
import type { Routine } from "@/lib/routines";
import { api } from "@/state/store";
import { Select } from "./Select";

/** The computers a routine can run on, while this computer syncs with others; null otherwise. */
export interface SyncPlaces { here: { id: string; name: string }; others: Array<{ id: string; name: string }> }

export function syncPlaces(view: AccountSyncView | null): SyncPlaces | null {
  if (!view || !view.device || view.status.state === "off") return null;
  return { here: view.device, others: view.devices };
}

export function useSyncPlaces(): SyncPlaces | null {
  const [places, setPlaces] = useState<SyncPlaces | null>(null);
  useEffect(() => {
    if (!pageIsThisComputer()) return;
    let live = true;
    void api<AccountSyncView>("/api/account-sync", { background: true }).then((view) => { if (live) setPlaces(syncPlaces(view)); }, () => {});
    return () => { live = false; };
  }, []);
  return places;
}

/** "Se ejecuta en <name>" for a routine placed on another of the person's computers; null when it runs here. */
export function runsElsewhereLine(routine: Pick<Routine, "runsOn"> | null | undefined, places: SyncPlaces | null): string | null {
  if (!routine?.runsOn || !places || routine.runsOn === places.here.id) return null;
  return t("accountSync.runsOnThere", { name: places.others.find((other) => other.id === routine.runsOn)?.name ?? t("accountSync.runsOnUnknown") });
}

/** The editor's "Se ejecuta en" select, and the save that places the routine once the routine itself is saved. */
export function useRunsOnChoice(routine: Routine | undefined): { field: ReactNode; save: (routineId: string) => Promise<void> } {
  const places = useSyncPlaces();
  const id = useId();
  const [choice, setChoice] = useState<string | null>(null);
  const current = routine?.runsOn ?? places?.here.id ?? "";
  const picked = choice ?? current;
  const field = places && places.others.length > 0 ? (
    <div data-routine-runs-on="" className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-[12px] font-medium text-ink-secondary">{t("accountSync.runsOn")}</label>
      <Select id={id} value={picked} onChange={(event) => setChoice(event.target.value)}>
        <option value={places.here.id}>{t("accountSync.runsOnHere")}</option>
        {places.others.map((other) => <option key={other.id} value={other.id}>{other.name}</option>)}
      </Select>
    </div>
  ) : null;
  const save = async (routineId: string) => {
    if (!places || picked === current) return;
    await api(`/api/account-sync/routine`, { method: "POST", body: JSON.stringify({ routineId, runsOn: picked }) });
  };
  return { field, save };
}
