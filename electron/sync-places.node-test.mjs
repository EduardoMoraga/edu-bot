import assert from "node:assert/strict";
import test from "node:test";

import { railPlaces } from "./cloud-rail.mjs";
import { createSyncPlaces, DESCRIPTOR_MS, syncedEnvironments } from "./sync-places.mjs";

const FFM = "https://ffm.tail1234.ts.net", MINI = "https://mac-mini.tail1234.ts.net", OFFICE = "https://bots.example.test";
const saved = (activeId = "local") => ({ activeId, environments: [
  { id: "local", kind: "local", name: "This computer" },
  { id: "ffm", kind: "remote", name: "FFM", origin: FFM },
  { id: "mini", kind: "remote", name: "Mac mini", origin: MINI },
  { id: "office", kind: "remote", name: "Office", origin: OFFICE },
] });
const view = (state, devices) => ({ status: { state }, devices });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function world(sync) {
  let clock = 1_000_000;
  const asked = [];
  const places = createSyncPlaces({
    now: () => clock,
    localRequest: async (route) => { asked.push(`local ${route}`); return json(sync()); },
    fetch: async (url, init) => {
      asked.push(`${new URL(url).origin} ${new URL(url).pathname} ${init.credentials}`);
      const ids = { [FFM]: "env-ffm", [MINI]: "env-mini", [OFFICE]: "env-office" };
      return json({ environmentId: ids[new URL(url).origin] });
    },
  });
  return { places, asked, advance: (ms) => { clock += ms; } };
}

test("the computers this one syncs with: their environment ids, only while sync runs", () => {
  const devices = [{ id: "d1", name: "FFM", environmentId: "env-ffm" }, { id: "d2", name: "Old", }];
  assert.deepEqual([...syncedEnvironments(view("ok", devices))], ["env-ffm"]);
  assert.deepEqual([...syncedEnvironments(view("offline", devices))], ["env-ffm"]);
  for (const state of ["off", "signed-out", "key-needed"]) assert.equal(syncedEnvironments(view(state, devices)).size, 0, state);
  assert.equal(syncedEnvironments(null).size, 0);
});

test("a saved server that is a computer syncing with this one has no circle; others stay, and the one on screen stays", async () => {
  let sync = view("ok", [{ id: "d-ffm", name: "FFM", environmentId: "env-ffm" }, { id: "d-mini", name: "Mac-mini", environmentId: "env-mini" }]);
  const { places, asked, advance } = world(() => sync);
  await places.refresh(saved().environments);
  assert.ok(asked.includes(`${FFM} /.well-known/openmausbot/environment omit`), "a saved server is asked only for its public descriptor");
  const rail = railPlaces({ saved: saved(), folded: (entry) => places.folds(entry) });
  assert.deepEqual(rail.map((place) => place.id), ["local", "office"]);
  assert.deepEqual(railPlaces({ saved: saved("ffm"), folded: (entry) => places.folds(entry) }).map((place) => place.id), ["local", "ffm", "office"]);

  sync = view("off", []);
  advance(DESCRIPTOR_MS + 1);
  await places.refresh(saved().environments);
  assert.deepEqual(railPlaces({ saved: saved(), folded: (entry) => places.folds(entry) }).map((place) => place.id), ["local", "ffm", "mini", "office"],
    "sync off: every circle is back");
});

test("only a server saved by hand folds, never a Cloud or a team", async () => {
  const { places } = world(() => view("ok", [{ id: "d", name: "Studio", environmentId: "env-ffm" }]));
  await places.refresh([{ id: "ffm", kind: "remote", name: "FFM", origin: FFM }]);
  assert.equal(places.folds({ id: "ffm", kind: "remote", name: "FFM", origin: FFM }), true);
  assert.equal(places.folds({ id: "c", kind: "remote", name: "Studio", origin: FFM, cloud: { id: "c" } }), false);
  assert.equal(places.folds({ id: "t", kind: "remote", name: "Acme", origin: FFM, team: { id: "t" } }), false);
});
