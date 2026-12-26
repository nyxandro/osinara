/**
 * Docker's package repository in apt's settings.
 *
 * Exports:
 * - `DOCKER_PACKAGE_SOURCES` / `DockerPackageSource`: Docker's own server, then the Yandex mirror.
 * - `DOCKER_SOURCE_PATH`: the file Docker's documentation prescribes for the repository.
 * - `probePackageSource`: whether a source really delivers its signed index to this server.
 * - `setAsideDockerSources`: puts older mentions of the repository out of apt's sight, reversibly.
 * - `writeDockerSource` / `removeDockerSource`.
 */
import type { InstallLog } from "../contracts.js";
import { InstallerError } from "../errors.js";
import { DOCKER_SIGNING_KEY } from "./docker-signing-key.js";
import type { SetupHost } from "./setup-host.js";
import type { AptTarget } from "./supported-distros.js";

export interface DockerPackageSource {
  readonly baseUrl: string;
  readonly id: "docker" | "yandex-mirror";
}

/** Both carry the same files; apt checks either against the key shipped with the installer. */
export const DOCKER_PACKAGE_SOURCES: readonly DockerPackageSource[] = [
  { baseUrl: "https://download.docker.com/linux", id: "docker" },
  { baseUrl: "https://mirror.yandex.ru/mirrors/download.docker.com/linux", id: "yandex-mirror" },
];

const KEYRING_DIR = "/etc/apt/keyrings";
const KEY_PATH = `${KEYRING_DIR}/docker.asc`;
const MAIN_LIST_PATH = "/etc/apt/sources.list";
const SOURCES_DIR = "/etc/apt/sources.list.d";
const SOURCE_NAME = "docker.sources";
export const DOCKER_SOURCE_PATH = `${SOURCES_DIR}/${SOURCE_NAME}`;
/** apt silently skips files with this ending. */
const SET_ASIDE_SUFFIX = ".disabled";
/** Matches Docker's server and mirrors that repeat its address, outside comments. */
const ACTIVE_DOCKER_MENTION = /^(?!\s*#).*download\.docker\.com\/linux/mu;

/** Reads the whole index: some networks let a connection open and then stop the data. */
export async function probePackageSource(
  source: DockerPackageSource,
  target: AptTarget,
  request: { readonly fetch: typeof fetch; readonly timeoutMs: number },
): Promise<void> {
  const url = `${source.baseUrl}/${target.distribution}/dists/${target.suite}/InRelease`;
  const response = await request.fetch(url, { signal: AbortSignal.timeout(request.timeoutMs) });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  const text = await response.text();
  if (!text.includes("END PGP SIGNATURE")) throw new Error(`${url} answered with something else than a signed index`);
}

/**
 * apt refuses to work at all when one repository is described twice with different key files, and a
 * leftover description may point at a server that does not answer. Returns how to undo the change.
 */
export async function setAsideDockerSources(host: SetupHost, log: InstallLog): Promise<() => Promise<void>> {
  if (ACTIVE_DOCKER_MENTION.test((await host.readText(MAIN_LIST_PATH)) ?? "")) {
    throw new InstallerError(
      "OSINARA_DOCKER_REPOSITORY_CONFLICT",
      `В файле ${MAIN_LIST_PATH} уже прописан адрес пакетов Docker, и новый с ним столкнётся`,
      { hint: "Уберите из этого файла строку с download.docker.com и повторите установку: нужный адрес она добавит сама" },
    );
  }
  // Ours may be left from an interrupted attempt.
  await removeDockerSource(host);
  const setAside: string[] = [];
  for (const name of (await host.listDirectory(SOURCES_DIR)) ?? []) {
    if (!/\.(?:list|sources)$/u.test(name)) continue;
    const path = `${SOURCES_DIR}/${name}`;
    if (!ACTIVE_DOCKER_MENTION.test((await host.readText(path)) ?? "")) continue;
    await host.rename(path, `${path}${SET_ASIDE_SUFFIX}`);
    setAside.push(path);
    log.write("DOCKER_SOURCE_SET_ASIDE", { path: `${path}${SET_ASIDE_SUFFIX}` });
  }
  return async () => {
    for (const path of setAside) await host.rename(`${path}${SET_ASIDE_SUFFIX}`, path);
  };
}

export async function writeDockerSource(
  host: SetupHost,
  source: DockerPackageSource,
  target: AptTarget,
): Promise<void> {
  await host.createDirectory(KEYRING_DIR);
  await host.writeText(KEY_PATH, DOCKER_SIGNING_KEY);
  await host.writeText(DOCKER_SOURCE_PATH, [
    "Types: deb",
    `URIs: ${source.baseUrl}/${target.distribution}`,
    `Suites: ${target.suite}`,
    "Components: stable",
    "Architectures: amd64",
    `Signed-By: ${KEY_PATH}`,
    "",
  ].join("\n"));
}

export async function removeDockerSource(host: SetupHost): Promise<void> {
  await host.remove(DOCKER_SOURCE_PATH);
}
