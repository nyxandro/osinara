/**
 * Waiting for the memory search service, which downloads its model at its first start.
 *
 * Exports:
 * - `MemoryModelContainerState`: what the caller reads from Docker on every poll.
 * - `WaitForMemoryModelInput`, `waitForMemoryModel`: resolves when the service is healthy.
 *
 * The model (intfloat/multilingual-e5-small) comes from Hugging Face, which is the weakest link of an
 * installation in Russia. There is no total limit: a slow download may take as long as it moves.
 */
import type { InstallLog, StepHandle } from "../contracts.js";
import { InstallerError } from "../errors.js";
import { formatMegabytes } from "./megabytes.js";
import type { Clock, Sleep } from "./timing.js";

const POLL_INTERVAL_MS = 3_000;
const STALL_MS = 4 * 60_000;
/** Docker restarts a failing container within a tenth of a second at first, so the count alone lies. */
const HOPELESS_RESTARTS = 5;
const HOPELESS_RESTARTS_MIN_MS = 60_000;
const MAX_LOG_LINES = 30;
/** Exit codes from 128 up mean the process was killed by a signal, not that it reported a failure. */
const FIRST_SIGNAL_EXIT_CODE = 128;
/** onnx/model.onnx plus tokenizer.json of the revision pinned in compose.production.yaml. */
const MODEL_BYTES = 470_268_510 + 17_082_730;

export interface MemoryModelContainerState {
  /** `State.ExitCode`: 0 while running, the last exit code while Docker waits to restart it. */
  readonly exitCode: number;
  /** `State.Health.Status`. "unhealthy" is normal here: Docker says so after ten minutes of downloading. */
  readonly health: "healthy" | "starting" | "unhealthy";
  /** `State.OOMKilled`. */
  readonly oomKilled: boolean;
  /** `RestartCount`. */
  readonly restartCount: number;
}

export interface WaitForMemoryModelInput {
  readonly clock: Clock;
  readonly containerHealth: () => Promise<MemoryModelContainerState>;
  /**
   * Disk space the model volume really occupies, in bytes. It must be allocated space (`du --block-size=1`
   * without `--apparent-size`, or `blocks * 512`): the downloader creates every file at its full length
   * first, so file sizes show a finished download from the first second. It must also work while the
   * container is between restarts, so read the volume from the host, not through `docker exec`.
   */
  readonly downloadedBytes: () => Promise<number>;
  readonly log: InstallLog;
  /** Last lines of the container, standard output and standard error together. */
  readonly recentLogs: () => Promise<string>;
  /** Aborting stops the wait, not the container, and rejects with the abort reason. */
  readonly signal?: AbortSignal;
  readonly sleep: Sleep;
  readonly step: StepHandle;
}

interface Observation {
  readonly bytes: number;
  readonly exitCode: number;
  readonly outOfMemory: boolean;
  readonly quietMs: number;
  readonly restarts: number;
}

function describe(bytes: number, growing: boolean, restarts: number): string {
  // After a broken download the service may fetch the model in another format on top of the first
  // half, so passing the expected size alone does not mean that everything is here.
  const activity = bytes >= MODEL_BYTES
    ? growing ? `скачано ${formatMegabytes(bytes)}` : "служба запускается"
    : bytes === 0
      ? "соединение с huggingface.co"
      : `скачано ${formatMegabytes(bytes)} из ${formatMegabytes(MODEL_BYTES)}`;
  return restarts > 0 ? `${activity}, перезапусков службы: ${restarts}` : activity;
}

async function lastLines(input: WaitForMemoryModelInput): Promise<string> {
  try {
    return (await input.recentLogs()).trimEnd().split("\n").slice(-MAX_LOG_LINES).join("\n");
  } catch (error) {
    // The wait has already failed; losing its reason to a failed log read would be worse.
    input.log.write("OSINARA_INSTALL_MEMORY_MODEL_LOGS_UNAVAILABLE", {
      detail: error instanceof Error ? error.message : String(error),
    });
    return "";
  }
}

function translate(observation: Observation, lines: string, logPath: string): InstallerError {
  const cause = new Error(
    `memory-embedding not healthy: bytes=${observation.bytes} exit=${observation.exitCode} `
    + `restarts=${observation.restarts} quietMs=${Math.round(observation.quietMs)}`,
  );
  if (observation.outOfMemory) {
    return new InstallerError(
      "OSINARA_INSTALL_MEMORY_MODEL_OUT_OF_MEMORY",
      "Службе, которая ищет по памяти бота, не хватило оперативной памяти сервера",
      {
        cause,
        hint: "Ей нужно около 1 ГБ. Остановите лишние программы или возьмите у хостинга тариф с большей памятью, затем повторите ту же команду.",
      },
    );
  }
  if (/no space left on device/iu.test(lines)) {
    return new InstallerError(
      "OSINARA_INSTALL_MEMORY_MODEL_NO_SPACE",
      "На диске сервера закончилось место, модель для поиска по памяти не поместилась",
      {
        cause,
        hint: "Свободное место показывает команда «df -h». Освободите его или увеличьте диск у хостинга, затем повторите ту же команду.",
      },
    );
  }
  if (observation.bytes < MODEL_BYTES && observation.exitCode < FIRST_SIGNAL_EXIT_CODE) {
    return new InstallerError(
      "OSINARA_INSTALL_MEMORY_MODEL_DOWNLOAD_STALLED",
      `Модель для поиска по памяти не скачивается с huggingface.co: получено ${formatMegabytes(observation.bytes)} из ${formatMegabytes(MODEL_BYTES)}, дальше скачивание не идёт`,
      {
        cause,
        hint: "Повторите ту же команду: скачанное сохранится. Если не поможет, спросите у хостинга, не закрыт ли доступ к адресам huggingface.co и us.aws.cdn.hf.co.",
      },
    );
  }
  return new InstallerError(
    "OSINARA_INSTALL_MEMORY_MODEL_START_FAILED",
    "Служба, которая ищет по памяти бота, не запустилась",
    {
      cause,
      hint: `Повторите ту же команду. Если ошибка вернётся, последние сообщения службы записаны в ${logPath}.`,
    },
  );
}

export async function waitForMemoryModel(input: WaitForMemoryModelInput): Promise<void> {
  const startedAt = input.clock();
  let grewAt = startedAt;
  let previousBytes = 0;
  // Restarts are held against the best result so far: a download that starts over after every break
  // grows each time and still never gets anywhere.
  let best: { readonly at: number; readonly bytes: number; readonly restartCount: number } | undefined;
  let firstRestartCount: number | undefined;
  let lastRestartCount = 0;
  let exitCode = 0;
  let outOfMemory = false;

  for (;;) {
    input.signal?.throwIfAborted();
    const state = await input.containerHealth();
    if (state.health === "healthy") {
      input.log.write("OSINARA_INSTALL_MEMORY_MODEL_READY", {
        bytes: previousBytes,
        durationMs: Math.round(input.clock() - startedAt),
      });
      return;
    }
    const bytes = await input.downloadedBytes();
    const now = input.clock();

    // A recreated container counts from zero again.
    if (firstRestartCount === undefined || state.restartCount < firstRestartCount) {
      firstRestartCount = state.restartCount;
      lastRestartCount = state.restartCount;
    }
    if (state.restartCount !== lastRestartCount) {
      input.log.write("OSINARA_INSTALL_MEMORY_MODEL_RESTARTED", { bytes, restartCount: state.restartCount });
      lastRestartCount = state.restartCount;
    }
    // Both are visible only between two starts, so the last ones seen are kept.
    if (state.exitCode !== 0) exitCode = state.exitCode;
    outOfMemory ||= state.oomKilled;

    const growing = bytes > previousBytes;
    if (growing) grewAt = now;
    previousBytes = bytes;
    if (best === undefined || bytes > best.bytes || state.restartCount < best.restartCount) {
      best = { at: now, bytes: Math.max(bytes, best?.bytes ?? 0), restartCount: state.restartCount };
    }
    input.step.update(describe(bytes, growing, state.restartCount - firstRestartCount));

    const restartsWithoutProgress = state.restartCount - best.restartCount;
    const keepsExiting = restartsWithoutProgress >= HOPELESS_RESTARTS && now - best.at >= HOPELESS_RESTARTS_MIN_MS;
    if (keepsExiting || now - grewAt >= STALL_MS) {
      const lines = await lastLines(input);
      const observation: Observation = {
        bytes: best.bytes,
        exitCode,
        outOfMemory,
        quietMs: now - grewAt,
        restarts: state.restartCount - firstRestartCount,
      };
      input.log.write("OSINARA_INSTALL_MEMORY_MODEL_FAILED", { ...observation, containerLog: lines });
      throw translate(observation, lines, input.log.path);
    }
    await pause(input);
  }
}

async function pause(input: WaitForMemoryModelInput): Promise<void> {
  try {
    await input.sleep(POLL_INTERVAL_MS, input.signal);
  } catch (error) {
    input.signal?.throwIfAborted();
    throw error;
  }
}
