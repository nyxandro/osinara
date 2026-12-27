/**
 * What this run of `osinara install` is allowed to do with the server.
 *
 * Exports:
 * - `InstallationClassification`: the six answers.
 * - `classifyInstallation`: a pure decision over the collected facts.
 *
 * Which answers permit deletion:
 * - `abandoned-files`: an empty directory or our own leftovers, nothing was ever started;
 *   `removeLeftoverFiles` needs no question.
 * - `resume`, `removal-interrupted`: only through `removeUnfinishedInstallation` and all its proofs.
 * - `already-installed`, `foreign-resources`: never.
 */
import { BASE_DIR } from "../host-layout.js";
import {
  APPLICATION_PROJECT,
  CERTIFICATE_VOLUME,
  EDGE_NETWORK,
  type DockerResources,
} from "./docker-resources.js";
import type { InstallationFacts, InstallationTree } from "./installation-facts.js";
import type { InstallationState } from "./installation-state.js";

export type InstallationClassification =
  | { readonly kind: "new" }
  /** Started by this installer and not finished. */
  | { readonly kind: "resume"; readonly state: InstallationState }
  /** The person already chose to start over and the deletion was cut short: finish it, do not ask. */
  | {
      readonly keepCertificates: boolean;
      readonly kind: "removal-interrupted";
      readonly state: InstallationState;
    }
  /** `manual`: set up by hand, without a state file. */
  | { readonly how: "manual" | "state"; readonly kind: "already-installed" }
  /** Parts of Osinara nobody can explain, or the person's own files; they are named, not touched. */
  | { readonly kind: "foreign-resources"; readonly names: readonly string[] }
  /** Installer files of an interrupted preparation or deletion; nothing else is left. */
  | { readonly kind: "abandoned-files" };

function dockerNames(docker: DockerResources, isReusable: (name: string, project: string | null) => boolean): string[] {
  return [
    ...[...docker.applicationContainers, ...docker.tlsContainers].map(({ name }) => name),
    ...docker.sandboxContainers,
    ...[...docker.volumes, ...docker.networks]
      .filter(({ name, project }) => !isReusable(name, project))
      .map(({ name }) => name),
  ];
}

/** What a start over leaves on purpose: certificates, and the network another proxy is attached to. */
function isLeftByStartOver(name: string, project: string | null): boolean {
  return name === CERTIFICATE_VOLUME || (name === EDGE_NETWORK && project === APPLICATION_PROJECT);
}

function classifyWithoutTree(facts: InstallationFacts): InstallationClassification {
  const names = [
    ...dockerNames(facts.docker, isLeftByStartOver),
    ...facts.units.filter(({ runsOsinara }) => !runsOsinara).map(({ path }) => path),
  ];
  if (names.length > 0) return { kind: "foreign-resources", names };
  // Osinara's units without the program they start are dead leftovers of an old deletion.
  return facts.units.length > 0 || facts.leftoverDirectories.length > 0
    ? { kind: "abandoned-files" }
    : { kind: "new" };
}

/**
 * `/opt/osinara` without a state file was made by hand: this installer shows the directory only together
 * with its state, and none of the releases before it ever got as far as writing files (#647).
 */
function classifyUnrecordedTree(facts: InstallationFacts, tree: InstallationTree): InstallationClassification {
  const isUsed = facts.owner.kind === "exists"
    || tree.hasBackups
    || tree.hasEnvironment
    || dockerNames(facts.docker, (name) => name === CERTIFICATE_VOLUME).length > 0;
  if (isUsed) return { how: "manual", kind: "already-installed" };
  if (tree.isEmpty) return { kind: "abandoned-files" };
  return { kind: "foreign-resources", names: tree.foreignPaths.length > 0 ? tree.foreignPaths : [BASE_DIR] };
}

export function classifyInstallation(facts: InstallationFacts): InstallationClassification {
  const { tree } = facts;
  if (tree === null) return classifyWithoutTree(facts);
  const { removal, state } = tree;
  if (state === null) return classifyUnrecordedTree(facts, tree);
  // A backup means an approved update went through: the release controller owns this installation.
  if (state.phase === "done" || tree.hasBackups) return { how: "state", kind: "already-installed" };
  // An owner who came after the cut keeps everything: that removal can never be finished.
  if (removal !== null && facts.owner.kind !== "exists") {
    return { keepCertificates: removal.keepCertificates, kind: "removal-interrupted", state };
  }
  return { kind: "resume", state };
}
