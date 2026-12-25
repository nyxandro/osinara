/**
 * Image download tests on virtual time.
 *
 * Constructs covered:
 * - `pullImages`: what is downloaded, when a download is given up, what is repeated, what a person is told.
 */
import { describe, expect, it } from "vitest";

import { isInstallerError } from "../errors.js";
import type { DockerEngineClient, PullEvent } from "./engine-client.js";
import { DockerEngineError, engineErrorFromMessage } from "./engine-errors.js";
import { pullImages } from "./image-pull.js";
import { createRecorders, createVirtualTime, type VirtualTime } from "./virtual-time.test-support.js";

const MINUTE = 60_000;
const POSTGRES = `pgvector/pgvector:pg17@sha256:${"01".repeat(32)}`;
const APP = `ghcr.io/nyxandro/osinara@sha256:${"02".repeat(32)}`;
const TRAEFIK = `traefik:v3.7.12@sha256:${"03".repeat(32)}`;

/** One attempt of the Engine: reports events, sleeps, then returns or throws. */
type Attempt = (emit: (event: PullEvent) => void, wait: (milliseconds: number) => Promise<void>) => Promise<void>;

function status(id: string, text: string): PullEvent {
  return { id, progress: null, status: text };
}

function bytes(current: number, total: number): PullEvent {
  return { id: "layer", progress: { current: current * 1e6, total: total * 1e6, unit: "bytes" }, status: "Downloading" };
}

const manifest = status("tag", "Pulling from somewhere");
const quick: Attempt = async (emit) => {
  emit(manifest);
  emit(status("layer", "Download complete"));
};
const failing = (message: string, httpStatus?: number): Attempt => async () => {
  throw engineErrorFromMessage(message, httpStatus);
};
const NETWORK_FAILURE = "dial tcp: lookup ghcr.io: no such host";

function engine(time: VirtualTime, options: {
  readonly attempts?: readonly Attempt[];
  readonly present?: readonly string[];
}): { readonly client: DockerEngineClient; readonly pulls: { readonly at: number; readonly image: string }[] } {
  const store = new Set(options.present);
  const pulls: { readonly at: number; readonly image: string }[] = [];
  return {
    client: {
      imageExists: async (reference) => store.has(reference),
      pull: async (reference, { onEvent, signal }) => {
        const attempt = options.attempts?.[pulls.length] ?? quick;
        pulls.push({ at: time.clock(), image: reference });
        await attempt(onEvent, async (milliseconds) => {
          await time.sleep(milliseconds, signal).catch((error: unknown) => {
            throw signal?.aborted ? signal.reason : error;
          });
        });
        store.add(reference);
      },
    },
    pulls,
  };
}

async function pull(options: {
  readonly attempts?: readonly Attempt[];
  readonly images?: readonly string[];
  readonly present?: readonly string[];
  readonly signal?: AbortSignal;
}) {
  const time = createVirtualTime();
  const { client, pulls } = engine(time, options);
  const recorders = createRecorders();
  const error: unknown = await time.run(pullImages({
    client,
    clock: time.clock,
    images: options.images ?? [APP],
    log: recorders.log,
    signal: options.signal,
    sleep: time.sleep,
    step: recorders.step,
  })).then(() => null, (reason: unknown) => reason);
  return { ...recorders, elapsed: time.clock(), error, pulls };
}

describe("pullImages", () => {
  it("downloads each missing image once, in order, and leaves the present ones alone", async () => {
    const result = await pull({ images: [POSTGRES, APP, POSTGRES, TRAEFIK, APP], present: [APP] });

    expect(result.error).toBeNull();
    expect(result.pulls.map(({ image }) => image)).toEqual([POSTGRES, TRAEFIK]);
  });

  it("shows which image is downloaded and how much of it is here", async () => {
    const result = await pull({
      attempts: [quick, async (emit) => {
        emit(manifest);
        emit(bytes(412, 896));
      }],
      images: [POSTGRES, APP],
    });

    expect(result.details).toContain("образ 2 из 2, 412 МБ из 896 МБ");
  });

  it("lets a slow download take hours as long as it moves", async () => {
    const result = await pull({
      attempts: [async (emit, wait) => {
        emit(manifest);
        for (let megabytes = 1; megabytes <= 100; megabytes += 1) {
          await wait(2 * MINUTE);
          emit(bytes(megabytes, 200));
        }
      }],
    });

    expect(result.error).toBeNull();
    expect(result.pulls).toHaveLength(1);
    expect(result.elapsed).toBeGreaterThan(3 * 60 * MINUTE);
  });

  it("gives up a frozen connection after three minutes even if the Engine keeps talking", async () => {
    const frozen: Attempt = async (emit, wait) => {
      emit(manifest);
      for (;;) {
        emit(bytes(16, 896));
        await wait(500);
      }
    };
    const result = await pull({ attempts: [frozen] });

    expect(result.error).toBeNull();
    expect(result.pulls).toHaveLength(2);
    expect(result.pulls[1]!.at).toBeGreaterThanOrEqual(3 * MINUTE);
    expect(result.pulls[1]!.at).toBeLessThan(3.5 * MINUTE);
    expect(result.events).toContainEqual({
      details: expect.objectContaining({ kind: "stalled" }) as unknown,
      event: "OSINARA_INSTALL_IMAGE_PULL_ATTEMPT_FAILED",
    });
  });

  it("does not mistake silent unpacking for a frozen connection, yet does not wait for it forever", async () => {
    const unpacking = (duration: number): Attempt => async (emit, wait) => {
      emit(manifest);
      emit(status("layer", "Download complete"));
      await wait(duration);
    };

    expect((await pull({ attempts: [unpacking(10 * MINUTE)] })).error).toBeNull();
    expect((await pull({ attempts: [unpacking(60 * MINUTE)] })).error).toMatchObject({
      code: "OSINARA_INSTALL_IMAGE_UNPACK_STALLED",
    });
  });

  it("repeats after a broken connection with growing pauses and tells about it", async () => {
    const result = await pull({ attempts: [failing(NETWORK_FAILURE), failing(NETWORK_FAILURE), failing(NETWORK_FAILURE)] });

    expect(result.error).toBeNull();
    const pauses = result.pulls.slice(1).map(({ at }, index) => at - result.pulls[index]!.at);
    expect(pauses).toHaveLength(3);
    expect(pauses).toEqual([...pauses].sort((left, right) => left - right));
    expect(new Set(pauses).size).toBe(3);
    expect(result.details.some((detail) => detail.includes("попытка 2 из 5 через"))).toBe(true);
  });

  it("stops after five attempts and names the storage that could not be reached", async () => {
    const result = await pull({ attempts: Array<Attempt>(9).fill(failing(NETWORK_FAILURE)) });

    expect(result.pulls).toHaveLength(5);
    expect(result.error).toMatchObject({
      cause: { kind: "network" },
      code: "OSINARA_INSTALL_IMAGE_REGISTRY_UNREACHABLE",
    });
    expect(isInstallerError(result.error) && result.error.explanation).toContain("GitHub");
    expect(isInstallerError(result.error) && result.error.hint).toContain("ghcr.io");
  });

  it("blames Docker Hub, not GitHub, for an image of Docker Hub", async () => {
    const result = await pull({ attempts: Array<Attempt>(5).fill(failing(NETWORK_FAILURE)), images: [POSTGRES] });

    expect(isInstallerError(result.error) && result.error.explanation).toContain("Docker Hub");
  });

  it.each([
    ["no space left on device", undefined, "OSINARA_INSTALL_IMAGE_NO_SPACE"],
    ["manifest unknown", 404, "OSINARA_INSTALL_IMAGE_NOT_FOUND"],
    ["error from registry: denied", 403, "OSINARA_INSTALL_IMAGE_ACCESS_DENIED"],
    ["failed to register layer: read-only file system", undefined, "OSINARA_INSTALL_IMAGE_PULL_FAILED"],
  ] as const)("does not repeat after: %s", async (message, httpStatus, code) => {
    const result = await pull({ attempts: [failing(message, httpStatus)] });

    expect(result.pulls).toHaveLength(1);
    expect(result.error).toMatchObject({ code, hint: expect.any(String) as unknown });
  });

  it("waits as long as the registry asks, unless that is too long to sit in front of", async () => {
    const patient = await pull({ attempts: [failing("toomanyrequests: retry-after: 2m", 429)] });
    expect(patient.error).toBeNull();
    expect(patient.pulls[1]!.at).toBe(2 * MINUTE);

    const hopeless = await pull({ attempts: [failing("toomanyrequests: retry-after: 6h", 429)] });
    expect(hopeless.pulls).toHaveLength(1);
    expect(hopeless.error).toMatchObject({ code: "OSINARA_INSTALL_IMAGE_RATE_LIMITED" });
    expect(isInstallerError(hopeless.error) && hopeless.error.hint).toContain("360 мин");
  });

  it("does not believe a finished stream without the image", async () => {
    const time = createVirtualTime();
    const { log, step } = createRecorders();
    let pulls = 0;
    const work = pullImages({
      client: { imageExists: async () => pulls >= 2, pull: async () => { pulls += 1; } },
      clock: time.clock,
      images: [APP],
      log,
      sleep: time.sleep,
      step,
    });

    await time.run(work);
    expect(pulls).toBe(2);
  });

  it("does not start when Docker is down, and says so", async () => {
    const time = createVirtualTime();
    const { log, step } = createRecorders();

    await expect(time.run(pullImages({
      client: {
        imageExists: async () => { throw new DockerEngineError("engine-unavailable", "connect ENOENT"); },
        pull: async () => { throw new Error("must not be called"); },
      },
      clock: time.clock,
      images: [APP],
      log,
      sleep: time.sleep,
      step,
    }))).rejects.toMatchObject({ code: "OSINARA_INSTALL_DOCKER_UNAVAILABLE" });
  });

  it("checks the whole list before the first download", async () => {
    const result = await pull({ images: [APP, "traefik"] });

    expect(result.error).toMatchObject({ code: "OSINARA_INSTALL_IMAGE_REFERENCE_INVALID" });
    expect(result.pulls).toEqual([]);
  });

  it("stops at once on abort, during a download and during a pause", async () => {
    const reason = new Error("cancelled by the person");
    const during = new AbortController();
    const download = await pull({
      attempts: [async (emit, wait) => {
        emit(manifest);
        during.abort(reason);
        await wait(MINUTE);
      }],
      signal: during.signal,
    });
    expect(download.error).toBe(reason);
    expect(download.pulls).toHaveLength(1);

    const between = new AbortController();
    const time = createVirtualTime();
    const { client, pulls } = engine(time, { attempts: [failing(NETWORK_FAILURE)] });
    const { log } = createRecorders();
    const work = pullImages({
      client,
      clock: time.clock,
      images: [APP],
      log,
      signal: between.signal,
      sleep: time.sleep,
      step: { update: (detail) => { if (detail.includes("через")) queueMicrotask(() => between.abort(reason)); } },
    });
    await expect(time.run(work)).rejects.toBe(reason);
    expect(pulls).toHaveLength(1);
  });
});
