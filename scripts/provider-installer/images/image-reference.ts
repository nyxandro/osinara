/**
 * Image references as the Docker Engine API and a person need them.
 *
 * Exports:
 * - `ImageReference`, `ImageRegistry`: a parsed reference and the storage it is downloaded from.
 * - `parseImageReference`: splits "name:tag@sha256:..." the way the official Docker client does.
 */
import { InstallerError } from "../errors.js";

export interface ImageRegistry {
  /** Hosts a download really talks to; a hosting provider may block any one of them. */
  readonly hosts: readonly string[];
  readonly title: string;
}

export interface ImageReference {
  /** Name plus the most exact selector. A digest wins over a tag, and Docker looks the image up by it. */
  readonly lookup: string;
  readonly name: string;
  readonly registry: ImageRegistry;
  /** Value of the Engine API parameter `tag`: it takes the digest when there is one. */
  readonly selector: string;
}

const NAME_PATTERN = /^[a-z0-9][a-z0-9._/:-]*$/u;
const TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/u;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const DOCKER_HUB: ImageRegistry = {
  hosts: ["registry-1.docker.io", "auth.docker.io", "production.cloudfront.docker.com"],
  title: "Docker Hub",
};
const GITHUB: ImageRegistry = {
  hosts: ["ghcr.io", "pkg-containers.githubusercontent.com"],
  title: "GitHub",
};

function registryOf(name: string): ImageRegistry {
  const [first] = name.split("/");
  // Docker's own rule: without a dot, a port or "localhost" the first part is a Docker Hub account.
  const host = name.includes("/") && first && /[.:]|^localhost$/u.test(first) ? first : "docker.io";
  if (host === "docker.io") return DOCKER_HUB;
  if (host === "ghcr.io") return GITHUB;
  return { hosts: [host], title: host };
}

export function parseImageReference(reference: string): ImageReference {
  const [named = "", digest, ...rest] = reference.split("@");
  const colon = named.lastIndexOf(":");
  const tagged = colon > named.lastIndexOf("/");
  const name = tagged ? named.slice(0, colon) : named;
  const tag = tagged ? named.slice(colon + 1) : undefined;
  const selector = digest ?? tag;
  if (
    rest.length > 0
    || !NAME_PATTERN.test(name)
    || (tag !== undefined && !TAG_PATTERN.test(tag))
    || (digest !== undefined && !DIGEST_PATTERN.test(digest))
    // Without a selector the Engine would download every tag of the repository.
    || selector === undefined
  ) {
    throw new InstallerError(
      "OSINARA_INSTALL_IMAGE_REFERENCE_INVALID",
      `Список частей программы повреждён: непонятная запись «${reference}»`,
      { hint: "Скачайте установщик заново той же командой, что и в первый раз." },
    );
  }
  return {
    lookup: digest === undefined ? `${name}:${selector}` : `${name}@${digest}`,
    name,
    registry: registryOf(name),
    selector,
  };
}
