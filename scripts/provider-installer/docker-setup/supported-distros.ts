/**
 * Systems on which the installer itself may install programs with apt.
 *
 * Exports:
 * - `aptTarget`: the distribution and release name of a supported system, null for any other.
 * - `isAptFamily`: whether advice for a person should speak in apt commands.
 */
import type { OsRelease } from "../preflight/os-release.js";

export interface AptTarget {
  readonly distribution: "debian" | "ubuntu";
  /** Release name used in repository addresses. */
  readonly suite: string;
}

/** The long-term releases Docker publishes packages for; interim Ubuntu releases live nine months. */
const SUITES: Readonly<Record<string, AptTarget>> = {
  "debian 12": { distribution: "debian", suite: "bookworm" },
  "debian 13": { distribution: "debian", suite: "trixie" },
  "ubuntu 22.04": { distribution: "ubuntu", suite: "jammy" },
  "ubuntu 24.04": { distribution: "ubuntu", suite: "noble" },
  "ubuntu 26.04": { distribution: "ubuntu", suite: "resolute" },
};

export function aptTarget(os: OsRelease | null): AptTarget | null {
  if (os === null || os.versionId === null) return null;
  return SUITES[`${os.id} ${os.versionId}`] ?? null;
}

export function isAptFamily(os: OsRelease | null): boolean {
  return os !== null && [os.id, ...os.idLike].some((family) => family === "debian" || family === "ubuntu");
}
