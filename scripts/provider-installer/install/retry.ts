/**
 * "Something went wrong" as a conversation instead of the end of the program.
 *
 * Exports:
 * - `rethrowIfStopped`: a stopped program is not a failure to talk about.
 * - `attemptStep`: one visible step repeated while the person wants to; its failure is recorded in the
 *   state file, so the next run can say where it stopped.
 */
import type { StepHandle } from "../contracts.js";
import { describeError, isCancellation } from "../errors.js";
import { readInstallationState, updateInstallationState } from "../state/installation-state.js";
import { stopForNow, type InstallContext } from "./context.js";

export function rethrowIfStopped(context: Pick<InstallContext, "signal">, error: unknown): void {
  if (context.signal.aborted) throw context.signal.reason;
  if (isCancellation(error)) throw error;
}

export async function recordFailure(context: InstallContext, step: string, error: unknown): Promise<void> {
  context.log.write("INSTALL_STEP_FAILED", { error, step });
  // Before the files are in place there is nothing to continue and nothing to record.
  if (await readInstallationState(context.host) === null) return;
  await updateInstallationState(context.host, {
    lastError: { at: context.now().toISOString(), code: describeError(error).code, step },
  });
}

export async function attemptStep<T>(
  context: InstallContext,
  step: string,
  title: string,
  run: (handle: StepHandle) => Promise<T>,
): Promise<T> {
  const { output, progress, prompts } = context;
  for (;;) {
    try {
      return await progress.step(title, run);
    } catch (error) {
      rethrowIfStopped(context, error);
      await recordFailure(context, step, error);
      output.failure(error);
      const next = await prompts.select("Что делаем дальше?", [
        { label: "Попробовать ещё раз", value: "retry" },
        { label: "Остановиться и продолжить позже", value: "stop" },
      ], { defaultValue: "retry" });
      if (next === "stop") throw stopForNow();
    }
  }
}
