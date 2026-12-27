/**
 * Running turns: the one place every channel, schedule and recovery starts a turn through.
 *
 * Export:
 * - `createTurnDispatcher`: `run` runs a created turn to its end and returns its outcome; `start`
 *   does the same in the background under the deploy admission; `recover` resumes the turns an
 *   earlier process left running, and any whose start the deploy admission refused, once the
 *   application confirms their rights still hold (`resumeAccess`, #542); it reports
 *   the turns it left unreported (it is repeated every minute); `reportsIdle` waits for those
 *   reports, `idle` for all background work; `stopRevoked` cancels the turns of this process whose
 *   person or chat has lost access (#642).
 *
 * A session's turns run one at a time, in creation order (`claimTurn`), so a turn created while an
 * earlier one runs waits for it. A turn this process already
 * runs is joined, never run twice. Its rights are read against the current records right before it starts, and
 * again when the application says access was taken away: a turn without them is cancelled, answers nobody and is
 * no failure. A turn that already ended returns its stored outcome. Child
 * turns are never started here: their parent turn drives them.
 */
import type { RunnerLock } from "./runner-lock.js";
import {
  listRunningRootTurns, listUnobservedRootTurns, loadTurn, loadUnobservedTurn, releaseOtherRunners,
} from "./turn/journal-repository.js";
import { AppError } from "../lib/app-error.js";
import type { SessionAuth } from "./context.js";
import { runTurn, type TurnOutcome, type TurnRuntime } from "./turn/run-turn.js";
import { failTurn } from "./turn/turn-failure.js";
import { reportUnobservedTurn, storedTurnOutcome } from "./turn/turn-observation.js";

export interface TurnDispatcher {
  run(turnId: string): Promise<TurnOutcome>;
  start(turnId: string): void;
  recover(): Promise<number>;
  /** At start, before the application takes requests: a person's answer cannot overtake a report. */
  reportsIdle(): Promise<void>;
  idle(): Promise<void>;
  /** Cancels every running or waiting turn of this process whose rights no longer hold; returns how many. */
  stopRevoked(): Promise<number>;
}

/** Wraps background work so a deploy sees it as busy; `null` when maintenance refuses new work. */
export type RuntimeAdmission = <T>(work: () => Promise<T>) => Promise<T | null>;

// Recovery closes a turn it never runs. A stopping process aborts nothing either: its turns stay for recovery.
const NEVER_ABORTED = new AbortController().signal;

interface ActiveTurn {
  /** Known once the turn is read, right before it starts. */
  auth: SessionAuth | null;
  readonly controller: AbortController;
  readonly outcome: Promise<TurnOutcome>;
}

/**
 * Whether an interrupted turn may still be finished: its rights were recorded when it was created, and the
 * application re-checks them against the current records before recovery runs it (#542).
 */
export type ResumeAccess = (auth: SessionAuth) => Promise<"allowed" | "revoked">;

export function createTurnDispatcher(input: {
  readonly admit: RuntimeAdmission;
  /** Asked before a turn starts, before recovery finishes one, and of every active turn by `stopRevoked`. */
  readonly resumeAccess: ResumeAccess;
  /** Recovery takes over other processes' turns only while this process holds it. */
  readonly runnerLock: Pick<RunnerLock, "ensureHeld">;
  readonly runtime: TurnRuntime;
  /** How often a waiting turn checks again when no in-process run signals that its session moved on. */
  readonly waitMilliseconds: number;
}): TurnDispatcher {
  const { runtime } = input;
  const active = new Map<string, ActiveTurn>();
  const reporting = new Map<string, Promise<void>>();
  const sessionWaiters = new Map<string, Set<() => void>>();
  const background = new Set<Promise<void>>();

  function waitForSession(sessionId: string): Promise<void> {
    return new Promise((resolve) => {
      const waiters = sessionWaiters.get(sessionId) ?? new Set();
      sessionWaiters.set(sessionId, waiters);
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        if (waiters.size === 0) sessionWaiters.delete(sessionId);
        resolve();
      };
      const timer = setTimeout(done, input.waitMilliseconds);
      waiters.add(done);
    });
  }

  function sessionMoved(sessionId: string): void {
    for (const waiter of [...sessionWaiters.get(sessionId) ?? []]) waiter();
  }

  function cancelRevoked(turnId: string, controller: AbortController): void {
    if (controller.signal.aborted) return;
    console.info(JSON.stringify({ code: "AGENT_TURN_ACCESS_REVOKED_CANCELLED", turnId }));
    controller.abort();
  }

  async function runUntilEnded(turnId: string, abortSignal: AbortSignal): Promise<TurnOutcome> {
    for (;;) {
      const outcome = await runTurn(runtime, turnId, { abortSignal });
      if (outcome.status !== "busy") return outcome;
      const turn = await loadTurn(runtime.database, turnId);
      if (turn.status !== "running") return await storedTurnOutcome(runtime.database, turn);
      await waitForSession(turn.sessionId);
    }
  }

  function run(turnId: string): Promise<TurnOutcome> {
    const joined = active.get(turnId);
    if (joined !== undefined) return joined.outcome;
    const controller = new AbortController();
    const outcome = (async () => {
      let sessionId: string | undefined;
      try {
        const turn = await loadTurn(runtime.database, turnId);
        sessionId = turn.sessionId;
        // Named before the check: access taken away while it runs is then found by `stopRevoked`.
        active.get(turnId)!.auth = turn.auth;
        if (turn.status === "running" && await input.resumeAccess(turn.auth) === "revoked") cancelRevoked(turnId, controller);
        return await runUntilEnded(turnId, controller.signal);
      } finally {
        active.delete(turnId);
        if (sessionId !== undefined) sessionMoved(sessionId);
      }
    })();
    active.set(turnId, { auth: null, controller, outcome });
    return outcome;
  }

  async function stopRevoked(): Promise<number> {
    let stopped = 0;
    for (const [turnId, turn] of [...active]) {
      if (turn.auth === null || turn.controller.signal.aborted || await input.resumeAccess(turn.auth) === "allowed") continue;
      cancelRevoked(turnId, turn.controller);
      stopped += 1;
    }
    return stopped;
  }

  function inBackground(turnId: string, failureCode: string, work: () => Promise<unknown>): Promise<void> {
    const running = (async () => {
      try {
        const ran = await input.admit(work);
        if (ran === null) console.info(JSON.stringify({ code: "AGENT_TURN_DEFERRED_BY_MAINTENANCE", turnId }));
      } catch (error) {
        // The background work is the boundary: nobody awaits it, so its failure is logged here once.
        console.error(JSON.stringify({ code: failureCode, error: error instanceof Error ? error.message : String(error), turnId }));
      }
    })();
    background.add(running);
    void running.finally(() => background.delete(running));
    return running;
  }

  function start(turnId: string): void {
    void inBackground(turnId, "AGENT_TURN_BACKGROUND_RUN_FAILED", () => run(turnId));
  }

  function report(turnId: string): void {
    const reported = inBackground(turnId, "AGENT_TURN_REPORT_FAILED", async () => {
      const entry = await loadUnobservedTurn(runtime.database, turnId);
      // A run of this process reports its own turn: it marks the report before it lets the turn go.
      if (entry === null || active.has(turnId)) return false;
      await reportUnobservedTurn(runtime, entry);
      return true;
    });
    // Also when maintenance held the report back: the next recovery tries it again.
    reporting.set(turnId, reported.finally(() => reporting.delete(turnId)));
  }

  async function recover(): Promise<number> {
    if (!await input.runnerLock.ensureHeld()) {
      // Another process took the lock over (this process is told to stop), or this process's own
      // ended session still holds it: either way nobody else's turns are taken over now.
      console.error(JSON.stringify({ code: "AGENT_TURN_RECOVERY_WITHOUT_LOCK", runnerId: runtime.runnerId }));
      return 0;
    }
    await releaseOtherRunners(runtime.database, runtime.runnerId);
    // Turns this process already runs or waits on are left alone; a repeated recovery is cheap.
    const turns = (await listRunningRootTurns(runtime.database)).filter((turn) => !active.has(turn.id));
    for (const turn of turns) {
      let access: "allowed" | "revoked";
      try {
        access = await input.resumeAccess(turn.auth);
      } catch (error) {
        // Unknown rights resume nothing: the turn waits for the next recovery, a minute later.
        console.error(JSON.stringify({
          code: "AGENT_TURN_RESUME_ACCESS_UNREADABLE", error: error instanceof Error ? error.message : String(error), turnId: turn.id,
        }));
        continue;
      }
      // This process may have started the turn while the check ran (a session's earlier turn ended meanwhile).
      if (active.has(turn.id)) continue;
      if (access === "allowed") {
        start(turn.id);
        continue;
      }
      try {
        // Closed as any failed turn, so its channel cleans up; the model is not called and nothing is answered.
        await failTurn(runtime.database, turn, new AppError(
          "AGENT_TURN_ACCESS_REVOKED", "Доступ к этому чату отозван, прерванный ход не продолжен",
        ), NEVER_ABORTED);
        report(turn.id);
      } catch (error) {
        // One turn that cannot be closed must not stop the pass, nor the application's start that runs it.
        console.error(JSON.stringify({
          code: "AGENT_TURN_RESUME_REVOKE_FAILED", error: error instanceof Error ? error.message : String(error), turnId: turn.id,
        }));
      }
    }
    const unreported = (await listUnobservedRootTurns(runtime.database)).filter((id) => !active.has(id) && !reporting.has(id));
    for (const turnId of unreported) report(turnId);
    if (turns.length + unreported.length > 0) {
      console.info(JSON.stringify({ code: "AGENT_TURNS_RECOVERED", count: turns.length, unreported: unreported.length }));
    }
    return turns.length + unreported.length;
  }

  async function reportsIdle(): Promise<void> {
    while (reporting.size > 0) await Promise.allSettled([...reporting.values()]);
  }

  async function idle(): Promise<void> {
    while (background.size > 0) await Promise.allSettled([...background]);
  }

  return { idle, recover, reportsIdle, run, start, stopRevoked };
}
