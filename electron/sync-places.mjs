// Servers saved by hand that are the person's own computers syncing with this one (account sync). Their bots are this
// computer's already, so the rail folds their circles away and the person sees one list of bots. A saved server is one
// of them when its descriptor's environment id is one that this computer's synced devices said in their manifests.
//
// Security: this computer's server is asked as its owner (the desktop's loopback); a saved server only for its public
// descriptor, with no sign-in. Nothing here reaches a page: the rail gets fewer circles, never the ids.
import { handSaved } from "./own-home-main.mjs";

export const SYNC_PLACES_MS = 60_000;
export const DESCRIPTOR_MS = 10 * 60_000;
const ASK_MS = 5_000;
const FOLDING = new Set(["ok", "offline", "error"]);

/** The environment ids of the computers this one syncs with, from GET /api/account-sync; none while sync is off or the
 * provider signed this computer out, so every circle is back as it was. */
export function syncedEnvironments(view) {
  if (!view || typeof view !== "object" || !FOLDING.has(view.status?.state) || !Array.isArray(view.devices)) return new Set();
  return new Set(view.devices.map((device) => device?.environmentId).filter((id) => typeof id === "string" && id.length > 0));
}

/**
 * @param {{ localRequest: (route: string, init?: RequestInit) => Promise<Response>, fetch: typeof fetch, now?: () => number, changed?: () => void, log?: (line: string) => void }} deps
 */
export function createSyncPlaces({ localRequest, fetch: fetchImpl, now = Date.now, changed = () => {}, log = () => {} }) {
  let synced = new Set(), syncedAt = -Infinity, asking = null;
  /** origin → { id: string | null, at: number, asking?: Promise<void> } */
  const descriptors = new Map();

  const same = (a, b) => a.size === b.size && [...a].every((id) => b.has(id));

  function readSynced() {
    asking ??= (async () => {
      try {
        const response = await localRequest("/api/account-sync", { signal: AbortSignal.timeout(ASK_MS) });
        const next = response.ok ? syncedEnvironments(await response.json()) : new Set();
        syncedAt = now();
        if (!same(next, synced)) { synced = next; changed(); }
      } catch (error) {
        syncedAt = now();
        log(`sync places: this computer did not say which computers sync with it (${error?.message ?? error})`);
      } finally {
        asking = null;
      }
    })();
    return asking;
  }

  function readDescriptor(origin) {
    const held = descriptors.get(origin) ?? { id: null, at: -Infinity };
    held.asking ??= (async () => {
      try {
        const response = await fetchImpl(`${origin}/.well-known/openmausbot/environment`, { redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(ASK_MS) });
        const body = response.ok ? await response.json() : null;
        const id = typeof body?.environmentId === "string" ? body.environmentId : null;
        const before = held.id;
        Object.assign(held, { id, at: now() });
        if (before !== id && id !== null && synced.has(id)) changed();
      } catch {
        held.at = now();
      } finally {
        held.asking = undefined;
      }
    })();
    descriptors.set(origin, held);
    return held.asking;
  }

  return {
    /** True for a server saved by hand that is one of the person's computers syncing with this one. Answers from what
     * is known and asks again in the background once that is old; `changed` says when the answer moved. */
    folds(entry) {
      if (!handSaved(entry)) return false;
      if (now() - syncedAt > SYNC_PLACES_MS) void readSynced();
      const held = descriptors.get(entry.origin);
      if (!held || now() - held.at > DESCRIPTOR_MS) void readDescriptor(entry.origin);
      return Boolean(held?.id) && synced.has(held.id);
    },
    /** Reads both again now, for a test or after sync connected. */
    async refresh(entries) {
      await Promise.all([readSynced(), ...entries.filter(handSaved).map((entry) => readDescriptor(entry.origin))]);
    },
  };
}
