import { DATA_DIR } from "./config.ts";
import { syncDeviceId } from "./sync/state.ts";

let device: string | null = null;

/** A routine placed on another account sync device never fires here. One with no device, as every routine had before
 * sync, runs here. */
export function runsHere(routine: { runsOn?: string }): boolean {
  if (routine.runsOn === undefined) return true;
  device ??= syncDeviceId(DATA_DIR);
  return routine.runsOn === device;
}
