import { computerOrigins, createTailnetComputers } from "../../electron/tailnet-computers.mjs";
import type { TailscaleReader } from "../tailnet-trust.ts";
import type { TailnetPeer } from "./account.ts";

/** The person's own computers on Tailscale whose Edu Bot takes Tailscale trust, as this computer finds them itself: never
 * from an address a page sends. `origins` is a test rig's way to reach a computer it names. */
export function tailnetPeers(deps: { tailscale: Pick<TailscaleReader, "status">; fetch?: typeof fetch; origins?: (name: string) => string[] }): () => Promise<TailnetPeer[]> {
  const computers = createTailnetComputers({ status: () => deps.tailscale.status(), fetch: deps.fetch ?? fetch, origins: deps.origins ?? computerOrigins });
  return async () => (await computers.list()).computers.flatMap((computer) =>
    computer.status === "eduBot" && computer.trust ? [{ id: computer.id, name: computer.name, address: computer.address }] : []);
}

/** `OMB_TEST_TAILNET_ORIGINS`, `{ "<tailnet name>": "<origin>" }`, read only by a server run from source. */
export function testTailnetOrigins(value: string | undefined): ((name: string) => string[]) | undefined {
  if (!value) return undefined;
  const map = JSON.parse(value) as Record<string, string>;
  return (name) => (map[name] ? [map[name]] : []);
}
