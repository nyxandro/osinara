/**
 * A connector's commands in the sandbox runner (#596).
 *
 * Exports:
 * - `runConnectorCommand`: runs one exact argv of the connector's program with a live token in a one-shot
 *   container that sees one workspace; the runner checks the command again with the connector's
 *   `runner-profile.ts` before it starts anything. Nothing is retried: a broken connection after the start
 *   leaves the outcome unknown, and the connector decides what to tell the model.
 * - `ConnectorExecutionRequest`, `ConnectorCommandResult`: its request and answer.
 */
import { SANDBOX_RUNNER_BASE_URL } from "../../config.js";
import type {
  ConnectorExecutionRequest,
  SandboxRunnerProcessResponse,
} from "../../lib/sandbox-runner/sandbox-runner-contract.js";
import { SandboxRunnerClient } from "../../lib/sandbox-runner/runner-client.js";

export type { ConnectorExecutionRequest };
export type ConnectorCommandResult = SandboxRunnerProcessResponse;

const runner = new SandboxRunnerClient(SANDBOX_RUNNER_BASE_URL);

export async function runConnectorCommand(
  request: ConnectorExecutionRequest,
  signal?: AbortSignal,
): Promise<ConnectorCommandResult> {
  return await runner.runConnector(request, signal);
}
