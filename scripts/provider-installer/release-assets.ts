/**
 * Files of one immutable Osinara release on GitHub.
 *
 * Exports:
 * - `releaseAssetUrl`: address of one file of one exact version; `latest` is never followed.
 * - `readBodyChunks`: a response body piece by piece.
 * - `ReleaseAssetsResolverDependencies`, `createReleaseAssetsResolver`: downloads the installation
 *   files whose version and hash are built into the program.
 */
import type { ReleaseAssets } from "./contracts.js";
import { InstallerError } from "./errors.js";

const RELEASE_DOWNLOADS_URL = "https://github.com/nyxandro/osinara/releases/download";
const INSTALLATION_ARCHIVE_NAME = "osinara-installation.tar.gz";
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const STABLE_SEMVER_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;
const REPEAT_HINT = "Проверьте, что с сервера открывается https://github.com, и вставьте команду установки ещё раз: "
  + "она продолжит с этого места.";

export interface ReleaseAssetsResolverDependencies {
  readonly archiveSha256: string;
  readonly fetch: typeof globalThis.fetch;
  readonly timeoutMs: number;
  readonly version: string;
}

export function releaseAssetUrl(version: string, name: string): string {
  return `${RELEASE_DOWNLOADS_URL}/v${version}/${name}`;
}

export async function* readBodyChunks(response: Response): AsyncGenerator<Uint8Array, void, undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    // Reached early when the reader of the chunks gave up: the rest must not keep downloading.
    await reader.cancel();
  }
}

function archiveInvalid(detail: string): InstallerError {
  return new InstallerError(
    "OSINARA_INSTALL_RELEASE_ARCHIVE_INVALID",
    "GitHub прислал не те файлы установки, которые ожидались",
    { cause: new Error(detail), hint: REPEAT_HINT },
  );
}

/** The limit holds for the bytes themselves: a server may omit their count or lie about it. */
async function readArchive(response: Response): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for await (const chunk of readBodyChunks(response)) {
    totalBytes += chunk.byteLength;
    if (totalBytes > MAX_ARCHIVE_BYTES) throw archiveInvalid(`archive exceeds ${MAX_ARCHIVE_BYTES} bytes`);
    chunks.push(chunk);
  }
  if (totalBytes === 0) throw archiveInvalid("archive is empty");

  const archive = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    archive.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return archive;
}

/** The version and the expected hash are fixed when the program is built. */
export function createReleaseAssetsResolver(
  dependencies: ReleaseAssetsResolverDependencies,
): () => Promise<ReleaseAssets> {
  const { archiveSha256, fetch, timeoutMs, version } = dependencies;
  return async () => {
    if (!STABLE_SEMVER_PATTERN.test(version) || !SHA256_PATTERN.test(archiveSha256)) {
      throw new InstallerError(
        "OSINARA_INSTALL_RELEASE_METADATA_INVALID",
        "Программа установки собрана с ошибкой: в ней нет версии или контрольной суммы Osinara",
        { hint: "Вставьте команду установки ещё раз: она скачает последнюю программу." },
      );
    }
    try {
      const response = await fetch(releaseAssetUrl(version, INSTALLATION_ARCHIVE_NAME), {
        headers: { Accept: "application/octet-stream" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status}`);
      return { archive: await readArchive(response), archiveSha256, version };
    } catch (error) {
      if (error instanceof InstallerError) throw error;
      throw new InstallerError(
        "OSINARA_INSTALL_RELEASE_DOWNLOAD_FAILED",
        `Не удалось скачать с GitHub файлы установки Osinara ${version}`,
        { cause: error, hint: REPEAT_HINT },
      );
    }
  };
}
