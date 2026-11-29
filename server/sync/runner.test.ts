import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { syncRunner, type RunOutcome } from "./runner.ts";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const SECOND = 1000, MINUTE = 60 * SECOND;

function counted(outcomes: RunOutcome[] = []) {
  const at: number[] = [];
  const attempt = async (): Promise<RunOutcome> => {
    at.push(Date.now());
    return outcomes.shift() ?? { kind: "ok" };
  };
  return { at, attempt };
}

const since = (start: number, times: number[]) => times.map((time) => (time - start) / SECOND);

it("runs 30 s after start, then every 5 minutes, and once soon after turns end", async () => {
  const start = Date.now();
  const runs = counted();
  const runner = syncRunner(runs.attempt);
  runner.start();
  await vi.advanceTimersByTimeAsync(29 * SECOND);
  expect(runs.at).toEqual([]);
  await vi.advanceTimersByTimeAsync(SECOND);
  expect(since(start, runs.at)).toEqual([30]);
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect(since(start, runs.at)).toEqual([30, 330]);
  runner.turnEnded();
  await vi.advanceTimersByTimeAsync(4 * SECOND);
  runner.turnEnded();
  await vi.advanceTimersByTimeAsync(10 * SECOND);
  expect(since(start, runs.at), "two turns, one run 10 s after the first").toEqual([30, 330, 340]);
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect(since(start, runs.at)).toEqual([30, 330, 340, 640]);
  runner.close();
  await vi.advanceTimersByTimeAsync(30 * MINUTE);
  expect(runs.at).toHaveLength(4);
});

it("never runs twice at once, and a run asked for meanwhile follows the one in progress", async () => {
  let open = 0, most = 0, runs = 0;
  const gates: Array<() => void> = [];
  const runner = syncRunner(async () => {
    runs++; open++; most = Math.max(most, open);
    await new Promise<void>((resolve) => gates.push(resolve));
    open--;
    return { kind: "ok" };
  });
  const first = runner.runNow(), second = runner.runNow(), third = runner.runNow();
  await vi.advanceTimersByTimeAsync(0);
  expect(runs).toBe(1);
  gates.shift()!();
  await first;
  await vi.advanceTimersByTimeAsync(0);
  gates.shift()!();
  await vi.advanceTimersByTimeAsync(0);
  gates.shift()!();
  await Promise.all([second, third]);
  expect(runs).toBe(3);
  expect(most).toBe(1);
  runner.close();
});

it("backs off 1, 2, 4… minutes up to 30 after failures, waits for GitHub's retry time, and resets after a success", async () => {
  const start = Date.now();
  const failed: RunOutcome = { kind: "failed" };
  const runs = counted([failed, failed, failed, failed, failed, failed, failed, { kind: "failed", retryAt: Date.now() + 200 * MINUTE }, { kind: "ok" }]);
  const runner = syncRunner(runs.attempt);
  await runner.runNow();
  await vi.advanceTimersByTimeAsync(300 * MINUTE);
  const gaps = runs.at.slice(1).map((time, at) => (time - runs.at[at]!) / MINUTE);
  expect(gaps.slice(0, 8)).toEqual([1, 2, 4, 8, 16, 30, 30, 200 - (runs.at[7]! - start) / MINUTE]);
  expect(gaps[8], "after a success, back to every 5 minutes").toBe(5);
  runner.turnEnded();
  runner.close();
});

it("stays off when there is nothing to sync, until started again", async () => {
  const runs = counted([{ kind: "idle" }]);
  const runner = syncRunner(runs.attempt);
  runner.start();
  await vi.advanceTimersByTimeAsync(30 * SECOND);
  runner.turnEnded();
  await vi.advanceTimersByTimeAsync(60 * MINUTE);
  expect(runs.at).toHaveLength(1);
  runner.start();
  await vi.advanceTimersByTimeAsync(30 * SECOND);
  expect(runs.at).toHaveLength(2);
  runner.close();
});
