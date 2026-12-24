/**
 * The turns this process runs, for code that has just taken somebody's access away (#642).
 *
 * Exports:
 * - `registerRunningTurns`: the application gives its dispatcher here once, at startup.
 * - `stopTurnsWithoutAccess`: cancels every running or waiting turn whose person or chat has no access any more.
 */
import type { TurnDispatcher } from "../runtime/dispatch.js";
import { AppError } from "./app-error.js";

type RunningTurns = Pick<TurnDispatcher, "stopRevoked">;

let runningTurns: RunningTurns | null = null;

export function registerRunningTurns(turns: RunningTurns | null): void {
  runningTurns = turns;
}

export async function stopTurnsWithoutAccess(): Promise<number> {
  if (runningTurns === null) {
    throw new AppError("AGENT_RUNNING_TURNS_UNREGISTERED", "Не удалось остановить идущие ответы: приложение ещё не запущено полностью");
  }
  return await runningTurns.stopRevoked();
}
