/**
 * Google Workspace's program in the sandbox runner (#596). Step 10 moves it to
 * `agent/connectors/google/runner-profile.ts` with the rest of the Google folder.
 *
 * Export:
 * - `runnerProfile`: the `gws` CLI with the live token in `GOOGLE_WORKSPACE_CLI_TOKEN`; the runner checks
 *   every command against the reviewed allowlist again before it starts the program, and the files it attaches
 *   against the copies it carries (#618).
 */
import type { ConnectorRunnerProfile } from "../host/contract.js";
import {
  classifyGoogleWorkspaceCommand,
  googleWorkspaceAttachmentArguments,
} from "./google-workspace/google-workspace-command-policy.js";

export const runnerProfile: ConnectorRunnerProfile = {
  binary: "/opt/osinara/gws",
  // Containers started before #596 carry the same label, so cleanup after the release still finds them.
  label: "dev.osinara.google-workspace-execution",
  memoryBytes: 2 * 1024 * 1024 * 1024,
  nanoCpus: 1_000_000_000,
  // One `gws` process: it never needs the room of a browser.
  pidsLimit: 256,
  tokenVariable: "GOOGLE_WORKSPACE_CLI_TOKEN",
  validate(argv) {
    classifyGoogleWorkspaceCommand(argv);
  },
  // A sending command's `-a`/`--attach` files (#618); the runner accepts only the copies it put there itself.
  attachmentArguments(argv) {
    return googleWorkspaceAttachmentArguments(argv);
  },
};
