/**
 * The test-only connector's program in the sandbox runner (#596): the runner's own tests run the shared
 * launcher with it, so they need no real connector. It is never in the runner's production list.
 *
 * Export:
 * - `runnerProfile`: a profile whose check rejects any command that starts with `forbidden`.
 */
import type { ConnectorRunnerProfile } from "../../host/contract.js";

export const runnerProfile: ConnectorRunnerProfile = {
  binary: "/opt/osinara/fixture",
  label: "dev.osinara.fixture-execution",
  memoryBytes: 512 * 1024 * 1024,
  nanoCpus: 500_000_000,
  pidsLimit: 64,
  tokenVariable: "FIXTURE_TOKEN",
  validate(argv) {
    if (argv[0] === "forbidden") throw new Error("FIXTURE_COMMAND_FORBIDDEN: the fixture never runs this command");
  },
};
