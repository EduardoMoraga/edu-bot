import { DATA_DIR } from "./config.ts";
import { syncDeviceId } from "./sync/state.ts";

export interface RoutinePlacement {
  /** The account sync device that runs it; the others only show it. */
  runsOn?: string;
}

const devices = new Map<string, string>();

/** A routine placed on another account sync device never fires here. A data folder where sync was never set up runs
 * every routine: a backup restored on another computer leaves the sync folder behind but keeps each `runsOn`. */
export function runsHere(routine: RoutinePlacement, dataDir: string = DATA_DIR): boolean {
  if (routine.runsOn === undefined) return true;
  let device = devices.get(dataDir) ?? null;
  if (device === null) {
    device = syncDeviceId(dataDir);
    if (device !== null) devices.set(dataDir, device);
  }
  return device === null || routine.runsOn === device;
}
