/**
 * Download of the program's images with visible progress on slow and flaky links.
 *
 * Exports:
 * - `PullImagesInput`, `pullImages`: downloads what is missing, one image at a time.
 *
 * The limit is lack of movement, not total time: 900 MB over a slow link is fine for an hour, and a
 * connection that froze after its first kilobytes is given up after three minutes. Images already on
 * the server are never touched, so a repeated installation continues with the missing ones.
 */
import type { InstallLog, StepHandle } from "../contracts.js";
import { InstallerError } from "../errors.js";
import type { DockerEngineClient } from "./engine-client.js";
import { DockerEngineError } from "./engine-errors.js";
import { translateImageFailure } from "./image-pull-errors.js";
import { parseImageReference, type ImageReference } from "./image-reference.js";
import { createLayerProgress, type LayerProgress } from "./layer-progress.js";
import { formatMegabytes } from "./megabytes.js";
import type { Clock, Sleep } from "./timing.js";

const DOWNLOAD_STALL_MS = 3 * 60_000;
/**
 * With everything downloaded only the disk is left, and Engine versions before 28 with the
 * containerd store say nothing at all while unpacking: silence there is not a broken connection.
 */
const UNPACK_STALL_MS = 15 * 60_000;
const STALL_CHECK_INTERVAL_MS = 1_000;
const RETRY_PAUSES_MS = [5_000, 15_000, 30_000, 60_000] as const;
const MAX_ATTEMPTS = RETRY_PAUSES_MS.length + 1;
/** A registry that asks for more than this is better obeyed by the person than by a frozen screen. */
const MAX_RETRY_AFTER_MS = 5 * 60_000;

export interface PullImagesInput {
  readonly client: DockerEngineClient;
  readonly clock: Clock;
  readonly images: readonly string[];
  readonly log: InstallLog;
  /** Aborting stops the download and rejects with the abort reason. */
  readonly signal?: AbortSignal;
  readonly sleep: Sleep;
  readonly step: StepHandle;
}

interface ImageTask {
  readonly count: number;
  readonly parsed: ImageReference;
  readonly position: number;
  readonly reference: string;
}

/** What went wrong in the pause line; the full reason of a final failure comes from its translation. */
function interruptionOf(error: DockerEngineError): string {
  if (error.kind === "rate-limit") return "хранилище просит подождать";
  if (error.kind === "engine-unavailable") return "Docker перестал отвечать";
  return "связь прервалась";
}

function describe(task: ImageTask, progress: LayerProgress, attempt: number): string {
  const { downloadedBytes, phase, totalBytes } = progress.current();
  const activity = phase === "connecting"
    ? `соединение с хранилищем ${task.parsed.registry.title}`
    : phase === "unpacking"
      ? "распаковка"
      : totalBytes === null
        ? `скачано ${formatMegabytes(downloadedBytes)}`
        : `${formatMegabytes(downloadedBytes)} из ${formatMegabytes(totalBytes)}`;
  const repeated = attempt > 1 ? `, попытка ${attempt} из ${MAX_ATTEMPTS}` : "";
  return `образ ${task.position} из ${task.count}, ${activity}${repeated}`;
}

/** One attempt; rejects with a standstill error when nothing moved for too long. */
async function attemptPull(
  input: PullImagesInput,
  task: ImageTask,
  progress: LayerProgress,
  attempt: number,
): Promise<void> {
  const standstill = new AbortController();
  const finished = new AbortController();
  let lastMovement = input.clock();
  progress.startAttempt();
  input.step.update(describe(task, progress, attempt));

  const watch = async (): Promise<void> => {
    while (!finished.signal.aborted) {
      try {
        await input.sleep(STALL_CHECK_INTERVAL_MS, finished.signal);
      } catch (error) {
        // Without a working watch the download would have no limit at all, so it ends with it.
        if (!finished.signal.aborted) standstill.abort(error);
        return;
      }
      const unpacking = progress.current().phase === "unpacking";
      const quietMs = input.clock() - lastMovement;
      if (quietMs < (unpacking ? UNPACK_STALL_MS : DOWNLOAD_STALL_MS)) continue;
      standstill.abort(new DockerEngineError(
        unpacking ? "unpack-stalled" : "stalled",
        `No ${unpacking ? "unpacking" : "download"} movement for ${Math.round(quietMs / 1_000)} s`,
      ));
      return;
    }
  };

  const watching = watch();
  try {
    await input.client.pull(task.reference, {
      onEvent: (event) => {
        if (progress.apply(event)) lastMovement = input.clock();
        input.step.update(describe(task, progress, attempt));
      },
      signal: input.signal ? AbortSignal.any([input.signal, standstill.signal]) : standstill.signal,
    });
  } finally {
    finished.abort();
    await watching;
  }
  if (!(await input.client.imageExists(task.reference, { signal: input.signal }))) {
    throw new DockerEngineError("network", "The download stream ended, but the image is not in the store");
  }
}

function asEngineError(error: unknown): DockerEngineError {
  if (error instanceof DockerEngineError) return error;
  throw error;
}

function failure(input: PullImagesInput, parsed: ImageReference, error: DockerEngineError): InstallerError {
  const stalledMs = error.kind === "stalled"
    ? DOWNLOAD_STALL_MS
    : error.kind === "unpack-stalled" ? UNPACK_STALL_MS : null;
  return translateImageFailure({ error, logPath: input.log.path, registry: parsed.registry, stalledMs });
}

/** Null when another attempt makes no sense. */
function pauseBeforeRetry(error: DockerEngineError, attempt: number): number | null {
  const regular = RETRY_PAUSES_MS[attempt - 1];
  if (!error.transient || regular === undefined) return null;
  const requested = error.retryAfterMs ?? 0;
  return requested > MAX_RETRY_AFTER_MS ? null : Math.max(regular, requested);
}

async function pullImage(input: PullImagesInput, task: ImageTask): Promise<void> {
  const progress = createLayerProgress();
  const startedAt = input.clock();
  for (let attempt = 1; ; attempt += 1) {
    input.log.write("OSINARA_INSTALL_IMAGE_PULL_STARTED", { attempt, image: task.reference });
    try {
      await attemptPull(input, task, progress, attempt);
      input.log.write("OSINARA_INSTALL_IMAGE_PULL_FINISHED", {
        attempt,
        bytes: progress.current().downloadedBytes,
        durationMs: Math.round(input.clock() - startedAt),
        image: task.reference,
      });
      return;
    } catch (cause) {
      input.signal?.throwIfAborted();
      const error = asEngineError(cause);
      const pauseMs = pauseBeforeRetry(error, attempt);
      input.log.write("OSINARA_INSTALL_IMAGE_PULL_ATTEMPT_FAILED", {
        attempt,
        detail: error.message,
        httpStatus: error.httpStatus,
        image: task.reference,
        kind: error.kind,
        nextAttemptInMs: pauseMs,
      });
      if (pauseMs === null) throw failure(input, task.parsed, error);
      input.step.update(
        `образ ${task.position} из ${task.count}, ${interruptionOf(error)}, `
        + `попытка ${attempt + 1} из ${MAX_ATTEMPTS} через ${Math.round(pauseMs / 1_000)} с`,
      );
      await pause(input, pauseMs);
    }
  }
}

async function pause(input: PullImagesInput, milliseconds: number): Promise<void> {
  try {
    await input.sleep(milliseconds, input.signal);
  } catch (error) {
    input.signal?.throwIfAborted();
    throw error;
  }
}

async function isPresent(input: PullImagesInput, reference: string, parsed: ImageReference): Promise<boolean> {
  try {
    return await input.client.imageExists(reference, { signal: input.signal });
  } catch (cause) {
    input.signal?.throwIfAborted();
    const error = asEngineError(cause);
    input.log.write("OSINARA_INSTALL_IMAGE_LOOKUP_FAILED", {
      detail: error.message,
      httpStatus: error.httpStatus,
      image: reference,
      kind: error.kind,
    });
    throw failure(input, parsed, error);
  }
}

export async function pullImages(input: PullImagesInput): Promise<void> {
  // A broken list must fail before the first gigabyte, not after it.
  const wanted = [...new Set(input.images)].map((reference) => ({ parsed: parseImageReference(reference), reference }));
  const missing: typeof wanted = [];
  for (const image of wanted) {
    if (await isPresent(input, image.reference, image.parsed)) {
      input.log.write("OSINARA_INSTALL_IMAGE_PRESENT", { image: image.reference });
    } else {
      missing.push(image);
    }
  }
  if (missing.length === 0) input.step.update("всё уже скачано");
  for (const [index, image] of missing.entries()) {
    await pullImage(input, { ...image, count: missing.length, position: index + 1 });
  }
}
