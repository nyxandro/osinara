/**
 * The copies of files a connector's command attaches, in its one-shot container (#618).
 *
 * Exports:
 * - `requireStagedAttachments`: checks that the command's file arguments are exactly the copies the request carries,
 *   before anything starts.
 * - `writeStagedAttachments`: writes those copies into the created, not yet started container.
 *
 * The application reads the files from the chat's folder outside the container and sends their bytes; the runner
 * never trusts it on paths. Each copy goes to `/attachments/<n>/<name>` as a plain read-only file, in a volume of
 * that container only, and the program runs with that folder as its working directory, outside of which it refuses
 * to attach anything. A command that names any other file, names a copy twice or leaves one unused stops here.
 */
import type Docker from "dockerode";
import tar from "tar-stream";

import type { ConnectorRunnerProfile } from "../../agent/connectors/host/contract.js";
import {
  CONNECTOR_ATTACHMENTS_DIRECTORY,
  type ConnectorExecutionRequest,
  connectorAttachmentPath,
} from "../../agent/lib/sandbox-runner/sandbox-runner-contract.js";

function invalid(reason: string): Error {
  return new Error(`AGENT_SANDBOX_RUNNER_ATTACHMENT_INVALID: ${reason}`);
}

export function requireStagedAttachments(profile: ConnectorRunnerProfile, request: ConnectorExecutionRequest): void {
  const copies = (request.attachments ?? []).map((file, index) => connectorAttachmentPath(index, file.name));
  const named = profile.attachmentArguments?.(request.argv) ?? [];
  if (copies.length > 0 && profile.attachmentArguments === undefined) throw invalid("the program takes no attachments");
  if (named.length !== copies.length) throw invalid("the command does not attach exactly the copies it carries");
  const expected = new Set(copies);
  for (const path of named) {
    if (!expected.delete(path)) throw invalid("the command attaches a file that is not one of its copies");
  }
}

export async function writeStagedAttachments(container: Docker.Container, request: ConnectorExecutionRequest): Promise<void> {
  if (request.attachments === undefined) return;
  const pack = tar.pack();
  for (const [index, file] of request.attachments.entries()) {
    pack.entry({ mode: 0o555, name: String(index + 1), type: "directory" });
    pack.entry({ mode: 0o444, name: `${index + 1}/${file.name}`, type: "file" }, Buffer.from(file.contentBase64, "base64"));
  }
  pack.finalize();
  await container.putArchive(pack, { path: CONNECTOR_ATTACHMENTS_DIRECTORY });
}
