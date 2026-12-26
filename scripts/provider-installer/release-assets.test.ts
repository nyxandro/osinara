/**
 * Release files download tests.
 *
 * Constructs covered:
 * - `createReleaseAssetsResolver`: one version-pinned archive, limits on what the network may send,
 *   and failures that keep their real cause.
 * - `readBodyChunks`: stops the download when its reader gives up.
 */
import { describe, expect, it, vi } from "vitest";

import { InstallerError } from "./errors.js";
import { createReleaseAssetsResolver, readBodyChunks } from "./release-assets.js";

const archiveSha256 = "a".repeat(64);

function resolver(
  fetch: typeof globalThis.fetch,
  metadata: { readonly archiveSha256?: string; readonly version?: string } = {},
) {
  return createReleaseAssetsResolver({ archiveSha256, fetch, timeoutMs: 30_000, version: "0.15.2", ...metadata });
}

async function failureOf(promise: Promise<unknown>): Promise<InstallerError> {
  const error: unknown = await promise.then(() => null, (reason: unknown) => reason);
  if (!(error instanceof InstallerError)) throw new Error(`Expected an InstallerError, got ${String(error)}`);
  return error;
}

describe("createReleaseAssetsResolver", () => {
  it("downloads only the exact repository tag and asset built into the program", async () => {
    const archive = Buffer.from("immutable installation bundle");
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(archive, { status: 200 }));

    await expect(resolver(fetch)()).resolves.toEqual({
      archive: new Uint8Array(archive),
      archiveSha256,
      version: "0.15.2",
    });
    expect(fetch).toHaveBeenCalledWith(
      "https://github.com/nyxandro/osinara/releases/download/v0.15.2/osinara-installation.tar.gz",
      { headers: { Accept: "application/octet-stream" }, signal: expect.any(AbortSignal) },
    );
  });

  it.each([
    { archiveSha256: "invalid" },
    { version: "v0.15.2" },
    { version: "0.15.2-beta.1" },
  ])("refuses wrong built-in metadata before the network: %j", async (metadata) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect((await failureOf(resolver(fetch, metadata)())).code).toBe("OSINARA_INSTALL_RELEASE_METADATA_INVALID");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["endless", new Uint8Array(16 * 1024 * 1024 + 1)],
    ["empty", new Uint8Array()],
  ])("refuses an %s answer", async (_name, body) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body));
    expect((await failureOf(resolver(fetch)())).code).toBe("OSINARA_INSTALL_RELEASE_ARCHIVE_INVALID");
  });

  it.each([
    ["a broken connection", async () => { throw new TypeError("socket details"); }, "socket details"],
    ["a refusal of GitHub", async () => new Response("no", { status: 503 }), "503"],
  ])("tells what to do after %s and keeps the cause for the log", async (_name, fetch, detail) => {
    const failure = await failureOf(resolver(fetch)());
    expect(failure.code).toBe("OSINARA_INSTALL_RELEASE_DOWNLOAD_FAILED");
    expect(failure.hint).toBeTruthy();
    expect(failure.message).not.toContain(detail);
    expect(String(failure.cause)).toContain(detail);
  });
});

describe("readBodyChunks", () => {
  it("stops the download when the reader gives up", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({
      cancel,
      pull: (controller) => controller.enqueue(new Uint8Array(1_024)),
    }));
    for await (const chunk of readBodyChunks(response)) {
      expect(chunk.byteLength).toBe(1_024);
      break;
    }
    expect(cancel).toHaveBeenCalledOnce();
  });
});
