/**
 * Memory model wait tests on virtual time.
 *
 * Constructs covered:
 * - `waitForMemoryModel`: how long to wait, when to give up, which reason a person is given.
 */
import { describe, expect, it } from "vitest";

import { waitForMemoryModel, type MemoryModelContainerState } from "./memory-model.js";
import { createRecorders, createVirtualTime } from "./virtual-time.test-support.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const MEGABYTE = 1_000_000;
const WHOLE_MODEL = 490 * MEGABYTE;

interface Moment extends Partial<MemoryModelContainerState> {
  readonly bytes?: number;
}

async function wait(at: (milliseconds: number) => Moment, options: {
  readonly logs?: () => Promise<string>;
  readonly signal?: AbortSignal;
} = {}) {
  const time = createVirtualTime();
  const recorders = createRecorders();
  const error: unknown = await time.run(waitForMemoryModel({
    clock: time.clock,
    containerHealth: async () => {
      const { exitCode = 0, health = "starting", oomKilled = false, restartCount = 0 } = at(time.clock());
      return { exitCode, health, oomKilled, restartCount };
    },
    downloadedBytes: async () => at(time.clock()).bytes ?? 0,
    log: recorders.log,
    recentLogs: options.logs ?? (async () => "last words of the service"),
    signal: options.signal,
    sleep: time.sleep,
    step: recorders.step,
  })).then(() => null, (reason: unknown) => reason);
  return { ...recorders, elapsed: time.clock(), error };
}

describe("waitForMemoryModel", () => {
  it("waits for hours while the model grows, although Docker already calls the service unhealthy", async () => {
    const result = await wait((now) => ({
      bytes: now * 40,
      health: now >= 3 * 60 * MINUTE ? "healthy" : now > 10 * MINUTE ? "unhealthy" : "starting",
    }));

    expect(result.error).toBeNull();
    expect(result.elapsed).toBeGreaterThanOrEqual(3 * 60 * MINUTE);
    expect(result.details).toContain("скачано 120 МБ из 487 МБ");
  });

  it("returns at once when the service is already healthy", async () => {
    expect(await wait(() => ({ health: "healthy" }))).toMatchObject({ elapsed: 0, error: null });
  });

  it("gives up four minutes after the last byte and blames the download, with the container's words in the log", async () => {
    const result = await wait((now) => ({ bytes: Math.min(now * 100, 12 * MEGABYTE) }));

    expect(result.error).toMatchObject({ code: "OSINARA_INSTALL_MEMORY_MODEL_DOWNLOAD_STALLED" });
    expect(result.elapsed).toBeGreaterThanOrEqual(6 * MINUTE);
    expect(result.elapsed).toBeLessThan(6 * MINUTE + 10 * SECOND);
    expect(result.events).toContainEqual({
      details: expect.objectContaining({ containerLog: "last words of the service" }) as unknown,
      event: "OSINARA_INSTALL_MEMORY_MODEL_FAILED",
    });
  });

  it("does not blame the download when the model is here and the service does not start", async () => {
    const result = await wait(() => ({ bytes: WHOLE_MODEL }));

    expect(result.error).toMatchObject({ code: "OSINARA_INSTALL_MEMORY_MODEL_START_FAILED" });
  });

  it("gives up early on a service that only keeps exiting", async () => {
    const result = await wait((now) => ({ bytes: WHOLE_MODEL, exitCode: 1, restartCount: Math.floor(now / (5 * SECOND)) }));

    expect(result.error).toMatchObject({ code: "OSINARA_INSTALL_MEMORY_MODEL_START_FAILED" });
    expect(result.elapsed).toBeLessThan(2 * MINUTE);
  });

  it("does not give up in the first seconds, when Docker restarts a service many times at once", async () => {
    const result = await wait((now) => ({
      health: now > 40 * SECOND ? "healthy" : "starting",
      restartCount: Math.min(8, Math.floor(now / SECOND)),
    }));

    expect(result.error).toBeNull();
  });

  it("forgives restarts that each bring the download further", async () => {
    const result = await wait((now) => ({
      bytes: now * 100,
      health: now > 80 * MINUTE ? "healthy" : "starting",
      restartCount: Math.floor(now / MINUTE),
    }));

    expect(result.error).toBeNull();
  });

  it("does not wait forever for a download that starts over after every break", async () => {
    const result = await wait((now) => ({
      bytes: (now % (2 * MINUTE)) * 1_000,
      exitCode: 1,
      restartCount: Math.floor(now / (2 * MINUTE)),
    }));

    expect(result.error).toMatchObject({ code: "OSINARA_INSTALL_MEMORY_MODEL_DOWNLOAD_STALLED" });
    expect(result.elapsed).toBeLessThan(15 * MINUTE);
  });

  it("does not hold against the service the restarts from before this run", async () => {
    const result = await wait((now) => ({ health: now > 2 * MINUTE ? "healthy" : "starting", restartCount: 40 }));

    expect(result.error).toBeNull();
  });

  it("names lack of memory even if Docker showed it only for a moment", async () => {
    const result = await wait((now) => ({
      bytes: WHOLE_MODEL,
      exitCode: now === 6 * SECOND ? 137 : 0,
      oomKilled: now === 6 * SECOND,
      restartCount: Math.floor(now / (6 * SECOND)),
    }));

    expect(result.error).toMatchObject({ code: "OSINARA_INSTALL_MEMORY_MODEL_OUT_OF_MEMORY" });
  });

  it("does not blame the download when the service was killed before it could start one", async () => {
    // 132: illegal instruction, seen only in the poll that falls between two starts.
    const result = await wait((now) => ({
      exitCode: now === 6 * SECOND ? 132 : 0,
      restartCount: Math.floor(now / (6 * SECOND)),
    }));

    expect(result.error).toMatchObject({ code: "OSINARA_INSTALL_MEMORY_MODEL_START_FAILED" });
  });

  it("names a full disk from the service's own words", async () => {
    const result = await wait(() => ({ bytes: MEGABYTE }), {
      logs: async () => "Error: I/O error No space left on device (os error 28)",
    });

    expect(result.error).toMatchObject({ code: "OSINARA_INSTALL_MEMORY_MODEL_NO_SPACE" });
  });

  it("keeps the reason of the failure when the container's log cannot be read", async () => {
    const result = await wait(() => ({ bytes: MEGABYTE }), {
      logs: async () => { throw new Error("no such container"); },
    });

    expect(result.error).toMatchObject({ code: "OSINARA_INSTALL_MEMORY_MODEL_DOWNLOAD_STALLED" });
    expect(result.events.map(({ event }) => event)).toContain("OSINARA_INSTALL_MEMORY_MODEL_LOGS_UNAVAILABLE");
  });

  it("stops at once on abort", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled by the person");
    const result = await wait((now) => {
      if (now >= 9 * SECOND) controller.abort(reason);
      return { bytes: now };
    }, { signal: controller.signal });

    expect(result.error).toBe(reason);
    expect(result.elapsed).toBeLessThan(MINUTE);
  });
});
