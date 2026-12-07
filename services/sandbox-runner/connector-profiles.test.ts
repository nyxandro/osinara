/**
 * Connector runner profile tests.
 *
 * Constructs covered:
 * - Every profile's program sits in the folder the durable sandbox hides from model-controlled Bash.
 * - Profile labels are distinct and never a sandbox label, so cleanup tells the two kinds apart.
 * - A profile's token variable never overrides the runner's own environment.
 * - An unknown profile is named with a stable code.
 * - The list holds exactly the installed connectors that have a `runner-profile.ts`, each under its own name.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { CONNECTOR_DECLARATIONS } from "../../agent/connectors/declarations.js";

import {
  CONNECTOR_RUNNER_PROFILES,
  connectorExecutionLabels,
  connectorRunnerProfile,
} from "./connector-profiles.js";
import { CONNECTOR_PROGRAM_FOLDER } from "./docker-sandbox-options.js";

const RUNNER_ENVIRONMENT = ["HOME", "HTTP_PROXY", "HTTPS_PROXY", "LANG", "NO_PROXY", "http_proxy", "https_proxy"];

describe("connector runner profiles", () => {
  const profiles = Object.entries(CONNECTOR_RUNNER_PROFILES);

  it("keeps every program inside the folder the sandbox hides", () => {
    expect(profiles.length).toBeGreaterThan(0);
    expect(profiles.filter(([, profile]) => !profile.binary.startsWith(`${CONNECTOR_PROGRAM_FOLDER}/`)))
      .toEqual([]);
  });

  it("gives each profile its own label outside the sandbox labels", () => {
    const labels = connectorExecutionLabels();
    expect(new Set(labels).size).toBe(profiles.length);
    expect(labels.filter((label) => label.startsWith("dev.osinara.sandbox."))).toEqual([]);
  });

  it("never lets a token variable replace the runner's environment", () => {
    expect(profiles.filter(([, profile]) => RUNNER_ENVIRONMENT.includes(profile.tokenVariable))).toEqual([]);
  });

  it("lists exactly the installed connectors that bring a runner profile", async () => {
    // A connector's folder is `agent/connectors/<name>`, as the boundary test holds.
    const profileFile = (name: string) => resolve("agent/connectors", name, "runner-profile.ts");
    const withProfile = CONNECTOR_DECLARATIONS.map(({ name }) => name).filter((name) => existsSync(profileFile(name)));
    expect(Object.keys(CONNECTOR_RUNNER_PROFILES).sort()).toEqual(withProfile.sort());
    for (const name of withProfile) {
      const module = await import(profileFile(name)) as { runnerProfile: unknown };
      expect(CONNECTOR_RUNNER_PROFILES[name]).toBe(module.runnerProfile);
    }
  });

  it("names a profile the runner does not have", () => {
    expect(() => connectorRunnerProfile("missing")).toThrow("AGENT_SANDBOX_RUNNER_CONNECTOR_PROFILE_UNKNOWN");
    expect(() => connectorRunnerProfile("toString")).toThrow("AGENT_SANDBOX_RUNNER_CONNECTOR_PROFILE_UNKNOWN");
    for (const [name, profile] of profiles) expect(connectorRunnerProfile(name)).toBe(profile);
  });
});
