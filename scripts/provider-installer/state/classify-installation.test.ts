/**
 * Decision table of a repeated `osinara install`.
 *
 * Constructs covered:
 * - Every known way to find a server: new, interrupted at each stage, finished, made by hand, half removed, with somebody's own files.
 * - Safety over all combinations of facts: whoever has an owner, data or running containers is never
 *   offered a deletion that skips the proofs.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { classifyInstallation, type InstallationClassification } from "./classify-installation.js";
import { APPLICATION_VOLUMES, CERTIFICATE_VOLUME, EDGE_NETWORK, NO_DOCKER_RESOURCES } from "./docker-resources.js";
import type { InstallationFacts } from "./installation-facts.js";
import {
  container,
  factsArbitrary,
  installationFacts,
  installationState,
  installationTree,
  network,
  volume,
} from "./installation.test-support.js";

const running = {
  ...NO_DOCKER_RESOURCES,
  applicationContainers: [container("postgres"), container("agent")],
  networks: [network(EDGE_NETWORK)],
  volumes: APPLICATION_VOLUMES.map((name) => volume(name)),
};
const certificates = { ...NO_DOCKER_RESOURCES, volumes: [volume(CERTIFICATE_VOLUME, { project: "osinara-tls" })] };
const ownUnit = { path: "/etc/systemd/system/osinara-deploy.timer", runsOsinara: true };
const foreignUnit = { path: "/etc/systemd/system/osinara-deploy.service", runsOsinara: false };
const staged = installationState({ phase: "staged" });
const started = installationState();
const done = installationState({ phase: "done" });
const installed = (how: "manual" | "state"): InstallationClassification => ({ how, kind: "already-installed" });
const resume = (state = started): InstallationClassification => ({ kind: "resume", state });
const foreign = (...names: string[]): InstallationClassification => ({ kind: "foreign-resources", names });

const TABLE: readonly (readonly [string, Partial<InstallationFacts>, InstallationClassification])[] = [
  // Nothing of ours on the server.
  ["a clean server", {}, { kind: "new" }],
  ["certificates kept by a start over", { docker: certificates }, { kind: "new" }],
  ["our network kept for the person's proxy", {
    docker: { ...NO_DOCKER_RESOURCES, networks: [network(EDGE_NETWORK)] },
  }, { kind: "new" }],
  ["a network under our name made by hand", {
    docker: { ...NO_DOCKER_RESOURCES, networks: [network(EDGE_NETWORK, null)] },
  }, foreign(EDGE_NETWORK)],
  ["containers of Osinara without its files", {
    docker: { ...NO_DOCKER_RESOURCES, applicationContainers: [container("agent")] },
  }, foreign("osinara-production-agent-1")],
  ["a database volume without the files that hold its password", {
    docker: { ...NO_DOCKER_RESOURCES, volumes: [volume("osinara-production-postgres-data")] },
  }, foreign("osinara-production-postgres-data")],
  ["somebody's unit under our name", { units: [foreignUnit] }, foreign(foreignUnit.path)],
  ["a dead update unit", { units: [ownUnit] }, { kind: "abandoned-files" }],
  ["an interrupted preparation next to the place", {
    leftoverDirectories: ["/opt/.osinara-staging"],
  }, { kind: "abandoned-files" }],

  // Recorded by this installer.
  ["killed before the database", { tree: installationTree({ state: staged }) }, resume(staged)],
  ["killed while only HTTPS was running", {
    docker: { ...NO_DOCKER_RESOURCES, applicationContainers: [container("edge")], tlsContainers: [container("traefik")] },
    tree: installationTree({ state: staged }),
  }, resume(staged)],
  ["killed after the database could exist", { docker: running, tree: installationTree({ state: started }) }, resume()],
  ["killed after the owner came", {
    docker: running, owner: { kind: "exists" }, tree: installationTree({ state: started }),
  }, resume()],
  ["finished", { docker: running, tree: installationTree({ state: done }) }, installed("state")],
  ["finished, with everything stopped and Docker removed", { tree: installationTree({ state: done }) }, installed("state")],
  ["not marked as finished, but already updated once", {
    docker: running, tree: installationTree({ hasBackups: true, state: started }),
  }, installed("state")],
  ["a start over cut short", {
    tree: installationTree({ removal: { keepCertificates: true }, state: started }),
  }, { keepCertificates: true, kind: "removal-interrupted", state: started }],
  ["a start over cut short before the assistant stopped, and then the owner came", {
    docker: running,
    owner: { kind: "exists" },
    tree: installationTree({ removal: { keepCertificates: true }, state: started }),
  }, resume()],

  // By hand.
  ["a host installed by hand", { docker: running, tree: installationTree() }, installed("manual")],
  ["a host installed by hand, nothing in Docker", { tree: installationTree() }, installed("manual")],
  ["a directory with somebody's files only", {
    tree: installationTree({ foreignPaths: ["/opt/osinara/tls/dynamic/shop.yaml"], hasEnvironment: false }),
  }, foreign("/opt/osinara/tls/dynamic/shop.yaml")],
  ["a host somebody is still preparing by hand", {
    tree: installationTree({ hasEnvironment: false }),
  }, foreign("/opt/osinara")],
  ["an empty directory", {
    tree: installationTree({ hasEnvironment: false, isEmpty: true }),
  }, { kind: "abandoned-files" }],
];

/** Deleted at once, without a question and without the proofs. */
function isDeletedAtOnce(classification: InstallationClassification): boolean {
  return classification.kind === "abandoned-files";
}

describe("classifyInstallation", () => {
  it.each(TABLE)("%s", (_case, facts, expected) => {
    expect(classifyInstallation(installationFacts(facts))).toEqual(expected);
  });

  it("never deletes at once, nor installs over, anything that is used or holds data", () => {
    fc.assert(fc.property(factsArbitrary, (facts) => {
      const hasData = facts.tree?.hasBackups === true
        || facts.docker.applicationContainers.length > 0
        || facts.docker.sandboxContainers.length > 0
        || facts.docker.volumes.some(({ name }) => APPLICATION_VOLUMES.includes(name));
      if (!hasData) return;

      const classification = classifyInstallation(facts);

      expect(isDeletedAtOnce(classification)).toBe(false);
      expect(classification.kind).not.toBe("new");
    }), { numRuns: 1_000 });
  });

  it("without an unfinished record, an owner or running containers rule out any deletion", () => {
    fc.assert(fc.property(factsArbitrary, (facts) => {
      const state = facts.tree?.state ?? null;
      const isUnfinished = state !== null && state.phase !== "done";
      const isUsed = facts.owner.kind === "exists"
        || facts.docker.applicationContainers.some((entry) => entry.state === "running");
      if (isUnfinished || !isUsed) return;

      expect(["already-installed", "foreign-resources"]).toContain(classifyInstallation(facts).kind);
    }), { numRuns: 1_000 });
  });

  it("never touches a finished installation, whatever else is on the server", () => {
    fc.assert(fc.property(factsArbitrary, (facts) => {
      const finished = { ...facts, tree: installationTree({ ...facts.tree, state: done }) };

      expect(classifyInstallation(finished)).toEqual(installed("state"));
    }));
  });
});
