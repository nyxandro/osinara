/**
 * Progress of one image assembled from the events of its layers.
 *
 * Exports:
 * - `ImageProgress`: what is known now: downloaded bytes, total when complete, current phase.
 * - `LayerProgress`, `createLayerProgress`: feeds events in, tells whether anything really moved.
 *
 * The two image stores of the Engine speak differently, and three habits would mislead a person:
 * - containerd repeats "Downloading" with the same byte ten times a second while the network stands
 *   still, and counts seconds while unpacking; only a changed value is movement.
 * - the classic store reports a full layer at the moment its download breaks, then goes on with a
 *   smaller total that counts from the break. Neither may move the shown number wrongly.
 * - sizes become known layer by layer, so the total stays unknown until the last one is.
 */
import type { PullEvent } from "./engine-client.js";

export interface ImageProgress {
  /** Never decreases, not even across attempts. */
  readonly downloadedBytes: number;
  /** `connecting`: not one byte yet; `unpacking`: everything is here, the disk is working. */
  readonly phase: "connecting" | "downloading" | "unpacking";
  readonly totalBytes: number | null;
}

export interface LayerProgress {
  /** Returns true when the event proves that the download or the unpacking moved. */
  readonly apply: (event: PullEvent) => boolean;
  readonly current: () => ImageProgress;
  /** Call before every new attempt: bytes stay, but the Engine has to find the image again. */
  readonly startAttempt: () => void;
}

interface Layer {
  downloaded: boolean;
  bytes: number;
  total: number | null;
}

const WAITING_STATUSES: ReadonlySet<string> = new Set(["Pulling fs layer", "Waiting"]);
const DOWNLOADED_STATUSES: ReadonlySet<string> = new Set([
  "Already exists",
  "Download complete",
  "Extracting",
  "Pull complete",
  "Verifying Checksum",
]);

function recordBytes(layer: Layer, progress: NonNullable<PullEvent["progress"]>): void {
  if (progress.total === null) {
    layer.bytes = Math.max(layer.bytes, progress.current);
    // More bytes than an earlier event promised: that size was wrong, not the count.
    if (layer.total !== null) layer.total = Math.max(layer.total, layer.bytes);
    return;
  }
  // The size may become known only after bytes were counted without it.
  layer.total = Math.max(layer.total ?? layer.bytes, progress.total);
  // "Full" is not believed until the next status confirms it: a broken download says the same.
  if (progress.current >= progress.total) return;
  const resumedFrom = layer.total - progress.total;
  layer.bytes = Math.max(layer.bytes, resumedFrom + progress.current);
}

export function createLayerProgress(): LayerProgress {
  const layers = new Map<string, Layer>();
  const lastSeen = new Map<string, string>();
  let manifestFound = false;

  const layerOf = (id: string): Layer => {
    const known = layers.get(id);
    if (known) return known;
    const created: Layer = { bytes: 0, downloaded: false, total: null };
    layers.set(id, created);
    return created;
  };

  const everythingDownloaded = (): boolean =>
    manifestFound && layers.size > 0 && [...layers.values()].every((layer) => layer.downloaded);

  return {
    apply: (event) => {
      if (event.status.startsWith("Pulling from ")) {
        // Its id is the image tag, not a layer.
        manifestFound = true;
      } else if (event.status === "Downloading") {
        const layer = layerOf(event.id);
        layer.downloaded = false;
        if (event.progress) recordBytes(layer, event.progress);
      } else if (WAITING_STATUSES.has(event.status) || event.status.startsWith("Retrying in ")) {
        layerOf(event.id).downloaded = false;
      } else if (DOWNLOADED_STATUSES.has(event.status)) {
        const layer = layerOf(event.id);
        layer.downloaded = true;
        layer.bytes = Math.max(layer.bytes, layer.total ?? 0);
      }

      const signature = `${event.status}|${event.progress?.current ?? ""}|${event.progress?.total ?? ""}`;
      if (lastSeen.get(event.id) === signature) return false;
      lastSeen.set(event.id, signature);
      // containerd shows a finished layer as "Extracting" while it waits for one that is still
      // downloading, so its ticking clock would hide a dead connection.
      return event.progress?.unit !== "seconds" || everythingDownloaded();
    },
    current: () => {
      const all = [...layers.values()];
      const downloadedBytes = all.reduce((sum, layer) => sum + layer.bytes, 0);
      const totalKnown = all.every((layer) => layer.downloaded || layer.total !== null);
      return {
        downloadedBytes,
        phase: everythingDownloaded() ? "unpacking" : downloadedBytes > 0 ? "downloading" : "connecting",
        totalBytes: totalKnown && all.length > 0
          ? all.reduce((sum, layer) => sum + (layer.total ?? layer.bytes), 0)
          : null,
      };
    },
    startAttempt: () => {
      manifestFound = false;
      lastSeen.clear();
    },
  };
}
