/**
 * Google Workspace runner profile tests (#596).
 *
 * Constructs covered:
 * - The shared launcher builds for Google the container the Google Workspace launcher built before #596.
 * - The runner's check is the reviewed allowlist: it rejects what the agent rejects.
 * - The files a sending command attaches are named to the runner, which accepts only its own copies (#618); the
 *   policy and the runner agree on where a copy lives.
 */
import { describe, expect, it } from "vitest";

import { connectorAttachmentPath } from "../../lib/sandbox-runner/sandbox-runner-contract.js";
import { buildConnectorContainerOptions } from "../../../services/sandbox-runner/docker-sandbox-options.js";
import { stagedAttachmentPath } from "./google-workspace/google-workspace-attachment-policy.js";
import { runnerProfile } from "./runner-profile.js";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";

const runtime = {
  egressNetwork: "osinara_sandbox-egress",
  image: "osinara-sandbox-runtime:local",
  project: "osinara",
  toolsVolume: "osinara_tool-environments",
  workspaceVolume: "osinara_workspace-data",
};

describe("Google Workspace runner profile", () => {
  it("gets the container the Google Workspace launcher built", () => {
    const dangerous = "$(touch /tmp/pwned); a && rm -rf /";
    const options = buildConnectorContainerOptions(runtime, runnerProfile, {
      accessToken: "access-secret",
      argv: ["gmail", "+send", "--subject", dangerous],
      profile: "google",
      timeoutMs: 60_000,
      workspaceId: WORKSPACE_ID,
    });

    // What `buildGoogleWorkspaceContainerOptions` returned for the same request before #596.
    expect(options).toEqual({
      AttachStderr: true,
      AttachStdin: false,
      AttachStdout: true,
      Cmd: ["/opt/osinara/gws", "gmail", "+send", "--subject", dangerous],
      Env: [
        "GOOGLE_WORKSPACE_CLI_TOKEN=access-secret",
        "HOME=/tmp",
        "HTTP_PROXY=http://sandbox-egress-proxy:3128",
        "HTTPS_PROXY=http://sandbox-egress-proxy:3128",
        "LANG=C.UTF-8",
        "NO_PROXY=localhost,127.0.0.1,sandbox-egress-proxy",
        "http_proxy=http://sandbox-egress-proxy:3128",
        "https_proxy=http://sandbox-egress-proxy:3128",
      ],
      HostConfig: {
        AutoRemove: false,
        CapDrop: ["ALL"],
        Init: true,
        Memory: 2 * 1024 * 1024 * 1024,
        Mounts: [{
          Source: "osinara_workspace-data",
          Target: "/workspace",
          Type: "volume",
          VolumeOptions: { Subpath: WORKSPACE_ID },
        }],
        NanoCpus: 1_000_000_000,
        NetworkMode: "osinara_sandbox-egress",
        PidsLimit: 256,
        Privileged: false,
        ReadonlyRootfs: true,
        SecurityOpt: ["no-new-privileges:true"],
        Tmpfs: { "/tmp": "rw,noexec,nosuid,size=64m,mode=1777" },
      },
      Image: "osinara-sandbox-runtime:local",
      Labels: {
        "dev.osinara.google-workspace-execution": "true",
        "dev.osinara.sandbox.project": "osinara",
      },
      OpenStdin: false,
      StdinOnce: false,
      Tty: false,
      WorkingDir: "/workspace",
    });
  });

  it("rejects in the runner what the reviewed allowlist rejects", () => {
    expect(() => runnerProfile.validate(["sh", "-c", "gws calendar events list"]))
      .toThrow("AGENT_GOOGLE_WORKSPACE_COMMAND_FORBIDDEN");
    expect(() => runnerProfile.validate(["calendar", "events", "list", "--params", "{}"])).not.toThrow();
  });

  it("names the files a sending command attaches, where the runner puts its copies", () => {
    const argv = ["gmail", "+send", "--to", "a@example.com", "--subject", "s", "--body", "b",
      "-a", "/attachments/1/акт.docx", "--attach=/attachments/2/фото.jpg"];
    expect(runnerProfile.attachmentArguments!(argv)).toEqual(["/attachments/1/акт.docx", "/attachments/2/фото.jpg"]);
    expect(runnerProfile.attachmentArguments!(["calendar", "+agenda", "--today"])).toEqual([]);
    expect(stagedAttachmentPath(0, "акт.docx")).toBe(connectorAttachmentPath(0, "акт.docx"));
  });
});
