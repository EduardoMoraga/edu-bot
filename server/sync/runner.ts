/** `idle`: nothing to sync until someone connects or enters the key; the runner waits for `start` or `runNow`. */
export type RunOutcome = { kind: "ok" } | { kind: "failed"; retryAt?: number } | { kind: "idle" };

export const RUNNER_TIMES = { first: 30_000, every: 5 * 60_000, afterTurn: 10_000, backoff: 60_000, longest: 30 * 60_000 };

/** Runs `attempt` 30 s after start, then every 5 minutes, and soon after a bot turn ends. Never two at once. After a
 * failure it waits 1, 2, 4… minutes, at most 30, or until GitHub's own retry time. */
export function syncRunner(attempt: () => Promise<RunOutcome>, { now = Date.now, times = RUNNER_TIMES } = {}) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dueAt = Infinity;
  let running: Promise<void> | null = null;
  let active = false;
  let closed = false;
  let turnWhileRunning = false;
  let failures = 0;

  function schedule(delay: number): void {
    if (timer) clearTimeout(timer);
    dueAt = now() + delay;
    timer = setTimeout(() => { timer = null; dueAt = Infinity; void runNow(); }, delay);
    timer.unref?.();
  }

  function settle(outcome: RunOutcome): void {
    const turnEnded = turnWhileRunning;
    turnWhileRunning = false;
    if (closed) return;
    if (outcome.kind === "idle") { active = false; failures = 0; return; }
    active = true;
    if (outcome.kind === "ok") { failures = 0; schedule(turnEnded ? times.afterTurn : times.every); return; }
    failures++;
    const backoff = Math.min(times.longest, times.backoff * 2 ** (failures - 1));
    schedule(Math.max(backoff, (outcome.retryAt ?? 0) - now()));
  }

  async function runNow(): Promise<void> {
    while (running) await running;
    running = attempt().catch((): RunOutcome => ({ kind: "failed" })).then(settle).finally(() => { running = null; });
    await running;
  }

  return {
    start(): void {
      if (closed) return;
      active = true;
      schedule(times.first);
    },
    /** Runs now, after the run in progress if there is one; resolves when that run ended. */
    runNow,
    turnEnded(): void {
      if (running) { turnWhileRunning = true; return; }
      if (!active || failures > 0 || now() + times.afterTurn >= dueAt) return;
      schedule(times.afterTurn);
    },
    close(): void {
      closed = true;
      active = false;
      if (timer) clearTimeout(timer);
      timer = null;
      dueAt = Infinity;
    },
  };
}

export type SyncRunner = ReturnType<typeof syncRunner>;
