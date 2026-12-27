/**
 * Sample and random installations for the tests of `state/`.
 *
 * Exports:
 * - `installationState`, `installationTree`, `installationFacts`: readable samples with overrides.
 * - `stateArbitrary`, `factsArbitrary`: every combination the schemas and the server allow.
 */
import fc from "fast-check";

import {
  APPLICATION_NETWORKS,
  APPLICATION_PROJECT,
  APPLICATION_VOLUMES,
  CERTIFICATE_VOLUME,
  NO_DOCKER_RESOURCES,
  type ContainerFact,
  type DockerResources,
  type NetworkFact,
  type VolumeFact,
} from "./docker-resources.js";
import type { InstallationFacts, InstallationTree } from "./installation-facts.js";
import type { InstallationState } from "./installation-state.js";
import type { OwnerPresence } from "./owner-presence.js";

export const STARTED_AT = "2026-12-24T19:00:00.500Z";

export function installationState(overrides: Partial<InstallationState> = {}): InstallationState {
  return {
    addressKind: "domain",
    cliVersion: "0.91.0",
    hostname: "bot.example.com",
    installId: "5f0e6a52-6f53-4f39-9d8e-0d7a7b2c1e11",
    lastError: null,
    phase: "data-started",
    releaseVersion: "0.91.0",
    schemaVersion: 1,
    startedAt: STARTED_AT,
    tlsMode: "managed",
    webhookAttemptedAt: null,
    ...overrides,
  };
}

export function installationTree(overrides: Partial<InstallationTree> = {}): InstallationTree {
  return {
    foreignPaths: [],
    hasBackups: false,
    hasEnvironment: true,
    isEmpty: false,
    removal: null,
    state: null,
    ...overrides,
  };
}

export function installationFacts(overrides: Partial<InstallationFacts> = {}): InstallationFacts {
  return {
    docker: NO_DOCKER_RESOURCES,
    leftoverDirectories: [],
    owner: { cause: new Error("not running"), kind: "unknown" },
    tree: null,
    units: [],
    ...overrides,
  };
}

export function container(service: string, state = "running"): ContainerFact {
  return { id: `id-${service}`, name: `${APPLICATION_PROJECT}-${service}-1`, service, state };
}

export function volume(name: string, overrides: Partial<VolumeFact> = {}): VolumeFact {
  return { createdAt: new Date(STARTED_AT), name, project: APPLICATION_PROJECT, ...overrides };
}

export function network(name: string, project: string | null = APPLICATION_PROJECT): NetworkFact {
  return { name, project };
}

const versionArbitrary = fc.tuple(fc.nat(99), fc.nat(99), fc.nat(99)).map((parts) => parts.join("."));
const timestampArbitrary = fc.date({
  max: new Date("2100-01-01T00:00:00Z"), min: new Date("2026-01-01T00:00:00Z"), noInvalidDate: true,
}).map((date) => date.toISOString());
const hostnameArbitrary = fc.oneof(
  fc.domain().map((name) => name.toLowerCase()).filter((name) => name.length <= 253),
  fc.ipV4(),
  fc.ipV4().map((address) => `${address.replaceAll(".", "-")}.sslip.io`),
);

export const stateArbitrary: fc.Arbitrary<InstallationState> = fc.record({
  addressKind: fc.constantFrom("domain", "ip", "sslip"),
  cliVersion: versionArbitrary,
  hostname: hostnameArbitrary,
  installId: fc.uuid({ version: 4 }),
  lastError: fc.option(fc.record({
    at: timestampArbitrary,
    code: fc.constantFrom("OSINARA_INSTALL_STAGE_FAILED", "OSINARA_CLI_OPERATION_FAILED"),
    step: fc.string({ minLength: 1, unit: "grapheme" }),
  })),
  phase: fc.constantFrom("staged", "data-started", "done"),
  releaseVersion: versionArbitrary,
  schemaVersion: fc.constant(1),
  startedAt: timestampArbitrary,
  tlsMode: fc.constantFrom("external", "managed"),
  webhookAttemptedAt: fc.option(timestampArbitrary),
});

const containerArbitrary: fc.Arbitrary<ContainerFact> = fc.record({
  id: fc.uuid(),
  name: fc.string({ minLength: 1 }),
  service: fc.constantFrom("agent", "edge", "migrate", "postgres", "traefik"),
  state: fc.constantFrom("created", "exited", "restarting", "running"),
});
const projectArbitrary = fc.constantFrom(APPLICATION_PROJECT, "someone-else", null);
const dockerArbitrary: fc.Arbitrary<DockerResources> = fc.oneof(
  fc.constant(NO_DOCKER_RESOURCES),
  fc.record({
    applicationContainers: fc.array(containerArbitrary, { maxLength: 3 }),
    networks: fc.subarray([...APPLICATION_NETWORKS]).chain((names) =>
      fc.tuple(...names.map((name) => projectArbitrary.map((project) => ({ name, project }))))),
    sandboxContainers: fc.array(fc.string({ minLength: 1 }), { maxLength: 2 }),
    tlsContainers: fc.array(containerArbitrary, { maxLength: 1 }),
    volumes: fc.subarray([...APPLICATION_VOLUMES, CERTIFICATE_VOLUME]).chain((names) =>
      fc.tuple(...names.map((name) => fc.record({
        createdAt: fc.date({ noInvalidDate: true }), name: fc.constant(name), project: projectArbitrary,
      })))),
  }),
);
/** The owner is known only from a running database, so the answer never comes without its container. */
const dockerAndOwnerArbitrary: fc.Arbitrary<Pick<InstallationFacts, "docker" | "owner">> = fc.oneof(
  dockerArbitrary.map((docker) => ({
    docker, owner: { cause: new Error("the database does not answer"), kind: "unknown" } as OwnerPresence,
  })),
  fc.tuple(dockerArbitrary, fc.constantFrom("absent", "exists")).map(([docker, kind]) => ({
    docker: { ...docker, applicationContainers: [...docker.applicationContainers, container("postgres")] },
    owner: { kind },
  })),
);
const treeArbitrary: fc.Arbitrary<InstallationTree> = fc.record({
  foreignPaths: fc.array(fc.constantFrom("/opt/osinara/notes.txt", "/opt/osinara/tls/dynamic/shop.yaml"), { maxLength: 2 }),
  hasBackups: fc.boolean(),
  hasEnvironment: fc.boolean(),
  isEmpty: fc.boolean(),
  removal: fc.option(fc.record({ keepCertificates: fc.boolean() })),
  state: fc.option(stateArbitrary),
});

/** Includes combinations no known scenario produces: the decision must be safe for them as well. */
export const factsArbitrary: fc.Arbitrary<InstallationFacts> = fc.tuple(
  dockerAndOwnerArbitrary,
  fc.record({
    leftoverDirectories: fc.subarray(["/opt/.osinara-staging", "/opt/.osinara-discarded"]),
    tree: fc.option(treeArbitrary),
    units: fc.array(fc.record({
      path: fc.constantFrom("/etc/systemd/system/osinara-deploy.service", "/etc/systemd/system/osinara-deploy.timer"),
      runsOsinara: fc.boolean(),
    }), { maxLength: 2 }),
  }),
).map(([docker, rest]) => ({ ...docker, ...rest }));
