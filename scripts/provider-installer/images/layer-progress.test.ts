/**
 * Image progress tests.
 *
 * Constructs covered:
 * - `createLayerProgress`: honest numbers and movement for both image stores of the Engine.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { PullEvent } from "./engine-client.js";
import { createLayerProgress, type LayerProgress } from "./layer-progress.js";

function status(id: string, text: string): PullEvent {
  return { id, progress: null, status: text };
}

function downloading(id: string, current: number, total: number | null): PullEvent {
  return { id, progress: { current, total, unit: "bytes" }, status: "Downloading" };
}

function unpackingFor(id: string, seconds: number): PullEvent {
  return { id, progress: { current: seconds, total: null, unit: "seconds" }, status: "Extracting" };
}

function started(...events: readonly PullEvent[]): LayerProgress {
  const progress = createLayerProgress();
  for (const event of [status("pg17", "Pulling from pgvector/pgvector"), ...events]) progress.apply(event);
  return progress;
}

describe("createLayerProgress", () => {
  it("shows the total only when the size of every layer is known", () => {
    const progress = started(status("a", "Pulling fs layer"), status("b", "Pulling fs layer"), downloading("a", 30, 100));
    expect(progress.current()).toEqual({ downloadedBytes: 30, phase: "downloading", totalBytes: null });

    progress.apply(downloading("b", 5, 50));
    expect(progress.current()).toEqual({ downloadedBytes: 35, phase: "downloading", totalBytes: 150 });
  });

  it("does not count layers that were already on the server", () => {
    const progress = started(status("a", "Already exists"), downloading("b", 5, 50));

    expect(progress.current()).toEqual({ downloadedBytes: 5, phase: "downloading", totalBytes: 50 });
  });

  it("survives a break inside the classic store: a false full layer, then a smaller remainder", () => {
    const progress = started(downloading("a", 300, 900), downloading("a", 900, 900));
    expect(progress.current().downloadedBytes).toBe(300);

    progress.apply(status("a", "Retrying in 5 seconds"));
    progress.apply(downloading("a", 100, 600));
    expect(progress.current()).toEqual({ downloadedBytes: 400, phase: "downloading", totalBytes: 900 });

    progress.apply(status("a", "Verifying Checksum"));
    expect(progress.current()).toEqual({ downloadedBytes: 900, phase: "unpacking", totalBytes: 900 });
  });

  it("keeps the number when a new attempt starts the layer over", () => {
    const progress = started(downloading("a", 300, 900));
    progress.startAttempt();
    progress.apply(status("pg17", "Pulling from pgvector/pgvector"));
    progress.apply(status("a", "Pulling fs layer"));
    progress.apply(downloading("a", 10, 900));

    expect(progress.current().downloadedBytes).toBe(300);
  });

  it("sees no movement in a repeated event", () => {
    const progress = started(downloading("a", 300, 900));

    expect(progress.apply(downloading("a", 300, 900))).toBe(false);
    expect(progress.apply(downloading("a", 301, 900))).toBe(true);
  });

  it("does not let the unpacking clock of one layer hide the frozen download of another", () => {
    const progress = started(status("a", "Download complete"), downloading("b", 5, 50));
    expect(progress.apply(unpackingFor("a", 7))).toBe(false);

    progress.apply(status("b", "Download complete"));
    expect(progress.apply(unpackingFor("a", 8))).toBe(true);
    expect(progress.current().phase).toBe("unpacking");
  });

  it("never shows less than before nor more than the total, whatever the Engine says", () => {
    const id = fc.constantFrom("a", "b", "c");
    const event = fc.oneof(
      fc.tuple(id, fc.constantFrom(
        "Pulling fs layer", "Waiting", "Verifying Checksum", "Download complete",
        "Already exists", "Pull complete", "Retrying in 3 seconds", "Something new",
      )).map(([layer, text]) => status(layer, text)),
      fc.tuple(id, fc.nat(2_000), fc.option(fc.integer({ max: 1_000, min: 1 })))
        .map(([layer, current, total]) => downloading(layer, current, total)),
      fc.tuple(id, fc.nat(90)).map(([layer, seconds]) => unpackingFor(layer, seconds)),
      fc.constant(null),
    );
    fc.assert(fc.property(fc.array(event, { maxLength: 40 }), (events) => {
      const progress = createLayerProgress();
      let shown = 0;
      for (const next of events) {
        if (next === null) progress.startAttempt();
        else progress.apply(next);
        const { downloadedBytes, totalBytes } = progress.current();
        expect(downloadedBytes).toBeGreaterThanOrEqual(shown);
        if (totalBytes !== null) expect(downloadedBytes).toBeLessThanOrEqual(totalBytes);
        shown = downloadedBytes;
      }
    }));
  });
});
