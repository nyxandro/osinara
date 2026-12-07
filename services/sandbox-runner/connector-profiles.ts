/**
 * The connectors' programs the sandbox runner may start (#596): one line per connector that has a
 * `runner-profile.ts`. The runner's bundle takes each profile and its command check at build time.
 *
 * Exports:
 * - `CONNECTOR_RUNNER_PROFILES`: profiles keyed by the connector's name.
 * - `connectorRunnerProfile`: the profile for a request, or `AGENT_SANDBOX_RUNNER_CONNECTOR_PROFILE_UNKNOWN`.
 * - `connectorExecutionLabels`: the labels that mark connector containers, for cleanup.
 */
import type { ConnectorRunnerProfile } from "../../agent/connectors/host/contract.js";
import { runnerProfile as google } from "../../agent/lib/google-workspace/google-workspace-runner-profile.js";

export const CONNECTOR_RUNNER_PROFILES: Readonly<Record<string, ConnectorRunnerProfile>> = {
  google,
};

export function connectorRunnerProfile(name: string): ConnectorRunnerProfile {
  if (!Object.hasOwn(CONNECTOR_RUNNER_PROFILES, name)) {
    throw new Error(`AGENT_SANDBOX_RUNNER_CONNECTOR_PROFILE_UNKNOWN: the runner has no profile "${name}"`);
  }
  return CONNECTOR_RUNNER_PROFILES[name]!;
}

export function connectorExecutionLabels(): string[] {
  return Object.values(CONNECTOR_RUNNER_PROFILES).map(({ label }) => label);
}
