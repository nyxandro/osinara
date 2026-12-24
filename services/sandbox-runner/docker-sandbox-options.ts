/**
 * Pure Docker container configuration for Osinara sandboxes.
 *
 * Exports:
 * - `SandboxDockerRuntime`: resolved Docker resources owned by Compose.
 * - `SANDBOX_CONTAINER_POLICY_VERSION`: invalidates containers created under older runtime policy.
 * - `buildSandboxContainerOptions`: creates fail-closed scoped container options.
 * - `buildConnectorContainerOptions`: creates a one-shot credential boundary for a connector's program.
 * - `CONNECTOR_PROGRAM_FOLDER`: where connectors' programs sit; the durable sandbox hides it.
 * - `resolveTrustedToolMount`: selects the only persistent HOME mount for a trusted session.
 */
import type Docker from "dockerode";

import type { ConnectorRunnerProfile } from "../../agent/connectors/host/contract.js";
import {
  CONNECTOR_ATTACHMENTS_DIRECTORY,
  type ConnectorExecutionRequest,
  type SandboxRunnerCreateRequest,
  type SandboxRunnerMount,
} from "../../agent/lib/sandbox-runner/sandbox-runner-contract.js";

export interface SandboxDockerRuntime {
  egressNetwork: string;
  image: string;
  project: string;
  toolsVolume: string;
  workspaceVolume: string;
}

export const SANDBOX_CONTAINER_POLICY_VERSION = "12";
export const CONNECTOR_PROGRAM_FOLDER = "/opt/osinara";

const AGENT_BROWSER_SESSION_NAME = "osinara";
const AGENT_BROWSER_RESTORE_SAVE_POLICY = "auto";
// An idle Chrome holds about 700 MB of a small host. The saved restore state keeps cookies and
// logins across a restart, so closing after 10 idle minutes costs only reopening the page.
const AGENT_BROWSER_IDLE_TIMEOUT_MILLISECONDS = 10 * 60 * 1000;
const PROXY_URL = "http://sandbox-egress-proxy:3128";
const BASE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
// Packages the image ships for skills, such as `docx`; the scope's own installs come first.
const SANDBOX_TOOLS_NODE_MODULES = "/opt/sandbox-tools/node_modules";
const RUSSIAN_TRUSTED_ROOT_CA_PATH =
  "/usr/local/share/ca-certificates/russian-trusted-root-ca.crt";
const SANDBOX_CPU_NANOSECONDS = 1_000_000_000;
const SANDBOX_MEMORY_BYTES = 2 * 1024 * 1024 * 1024;
// The limit counts threads: one Chromium takes ~170–200, two ~345. Room for the main agent's browser and one
// background task's, with commands beside them (#529). Two browsers then share the 2 GB: memory, not this
// limit, bounds them, and the kernel ends the heaviest tab first.
const SANDBOX_PIDS_LIMIT = 512;
const SANDBOX_SHM_BYTES = 256 * 1024 * 1024;

function volumeMount(source: string, target: string, subpath: string): Docker.MountSettings {
  // Docker Engine accepts Subpath without the optional driver fields over the HTTP API.
  return {
    Source: source,
    Target: target,
    Type: "volume",
    VolumeOptions: { Subpath: subpath },
  } as Docker.MountSettings;
}

function workspaceMounts(
  runtime: SandboxDockerRuntime,
  mounts: readonly SandboxRunnerMount[],
): Docker.MountSettings[] {
  return mounts.map((mount) =>
    volumeMount(runtime.workspaceVolume, `/workspace/${mount.mountPoint}`, mount.workspaceId)
  );
}

export function resolveTrustedToolMount(
  mounts: readonly SandboxRunnerMount[],
): SandboxRunnerMount {
  // Private sessions prefer personal state; family sessions have only their family mount.
  const primary = mounts.find((mount) => mount.mountPoint === "personal") ?? mounts[0];
  if (!primary || primary.mountPoint === "group") {
    throw new Error(
      "AGENT_SANDBOX_RUNNER_TOOL_SCOPE_INVALID: Trusted tool environment is missing",
    );
  }
  return primary;
}

export function resolveSandboxToolMount(request: SandboxRunnerCreateRequest): SandboxRunnerMount {
  if (request.access !== "group-tools") return resolveTrustedToolMount(request.mounts);
  if (request.mounts.length !== 1 || request.mounts[0]?.mountPoint !== "group") {
    throw new Error("AGENT_SANDBOX_RUNNER_SCOPE_INVALID: Group tools require one group workspace");
  }
  return request.mounts[0];
}

function toolsMount(
  runtime: SandboxDockerRuntime,
  mount: SandboxRunnerMount,
): Docker.MountSettings {
  return volumeMount(runtime.toolsVolume, `/tools/${mount.mountPoint}`, mount.workspaceId);
}

function toolsEnvironment(primary: SandboxRunnerMount): string[] {
  const root = `/tools/${primary.mountPoint}`;
  const executablePaths = [`${root}/npm/bin`, `${root}/python/bin`, `${root}/bin`];
  return [
    // Marks what a page says in the browser's output with the page's address (#637).
    "AGENT_BROWSER_CONTENT_BOUNDARIES=1",
    `AGENT_BROWSER_IDLE_TIMEOUT_MS=${AGENT_BROWSER_IDLE_TIMEOUT_MILLISECONDS}`,
    `AGENT_BROWSER_RESTORE=${AGENT_BROWSER_SESSION_NAME}`,
    `AGENT_BROWSER_RESTORE_SAVE=${AGENT_BROWSER_RESTORE_SAVE_POLICY}`,
    `AGENT_BROWSER_SESSION=${AGENT_BROWSER_SESSION_NAME}`,
    `AGENT_BROWSER_PROXY=${PROXY_URL}`,
    "AGENT_BROWSER_EXECUTABLE_PATH=/usr/local/bin/osinara-chromium",
    `HOME=${root}/home`,
    `PATH=${[...executablePaths, BASE_PATH].join(":")}`,
    `NPM_CONFIG_PREFIX=${root}/npm`,
    `NODE_PATH=${root}/npm/lib/node_modules:${SANDBOX_TOOLS_NODE_MODULES}`,
    `NODE_EXTRA_CA_CERTS=${RUSSIAN_TRUSTED_ROOT_CA_PATH}`,
    "NODE_USE_ENV_PROXY=1",
    `PIP_CACHE_DIR=${root}/cache/pip`,
    `PLAYWRIGHT_BROWSERS_PATH=${root}/cache/ms-playwright`,
    `XDG_CACHE_HOME=${root}/cache`,
    `VIRTUAL_ENV=${root}/python`,
    `HTTP_PROXY=${PROXY_URL}`,
    `HTTPS_PROXY=${PROXY_URL}`,
    `http_proxy=${PROXY_URL}`,
    `https_proxy=${PROXY_URL}`,
    "NO_PROXY=localhost,127.0.0.1,sandbox-egress-proxy",
    "LANG=C.UTF-8",
  ];
}

function isolatedEnvironment(): string[] {
  return [
    "HOME=/tmp/home",
    `PATH=${BASE_PATH}`,
    "LANG=C.UTF-8",
  ];
}

/**
 * The workspace whose network of its own a sandbox runs on: an external group's Bash, or a guest's trusted
 * sandbox (#471), named after the guest's personal workspace. Null for the family's shared sandbox network.
 */
export function ownNetworkWorkspaceId(request: SandboxRunnerCreateRequest): string | null {
  if (request.access === "group-tools") return request.mounts[0]!.workspaceId;
  if (request.access !== "trusted" || !request.ownNetwork) return null;
  const personal = request.mounts.find((mount) => mount.mountPoint === "personal");
  if (!personal) throw new Error("AGENT_SANDBOX_RUNNER_SCOPE_INVALID: Own network requires a personal workspace");
  return personal.workspaceId;
}

export function buildSandboxContainerOptions(
  runtime: SandboxDockerRuntime,
  request: SandboxRunnerCreateRequest,
  groupNetwork?: string,
): Docker.ContainerCreateOptions {
  const trusted = request.access === "trusted";
  const toolsEnabled = request.access !== "restricted";
  const networkWorkspaceId = ownNetworkWorkspaceId(request);
  if (networkWorkspaceId !== null && (!groupNetwork || groupNetwork === runtime.egressNetwork)) {
    throw new Error("AGENT_SANDBOX_GROUP_NETWORK_REQUIRED: This sandbox requires a dedicated network of its own");
  }
  const toolMount = toolsEnabled ? resolveSandboxToolMount(request) : null;
  const mounts = workspaceMounts(runtime, request.mounts);
  if (toolMount) {
    mounts.push(toolsMount(runtime, toolMount));
  }

  return {
    AttachStderr: false,
    AttachStdin: false,
    AttachStdout: false,
    Cmd: ["sleep", "infinity"],
    Env: toolMount ? toolsEnvironment(toolMount) : isolatedEnvironment(),
    HostConfig: {
      AutoRemove: false,
      CapDrop: ["ALL"],
      // Docker's init process reaps Chromium descendants so durable sandboxes do not exhaust PIDs.
      Init: true,
      Memory: SANDBOX_MEMORY_BYTES,
      Mounts: mounts,
      NanoCpus: SANDBOX_CPU_NANOSECONDS,
      NetworkMode: networkWorkspaceId !== null ? groupNetwork : trusted ? runtime.egressNetwork : "none",
      PidsLimit: SANDBOX_PIDS_LIMIT,
      Privileged: false,
      ReadonlyRootfs: false,
      SecurityOpt: ["no-new-privileges:true"],
      ShmSize: SANDBOX_SHM_BYTES,
      // The shared image contains the connectors' programs, but durable model-controlled Bash must never see them.
      Tmpfs: {
        [CONNECTOR_PROGRAM_FOLDER]: "ro,noexec,nosuid,size=64k,mode=0555",
        "/tmp": "rw,noexec,nosuid,size=512m,mode=1777",
      },
    },
    Image: runtime.image,
    Labels: {
      "dev.osinara.sandbox.access": request.access,
      "dev.osinara.sandbox.agent-session-id": request.agentSessionId,
      "dev.osinara.sandbox.policy-version": SANDBOX_CONTAINER_POLICY_VERSION,
      "dev.osinara.sandbox.project": runtime.project,
      "dev.osinara.sandbox.session-id": request.sandboxSessionId,
      // The label keeps the network until its last container is gone, then lets it be removed.
      ...(networkWorkspaceId === null ? {} : { "dev.osinara.sandbox.group-workspace-id": networkWorkspaceId }),
    },
    OpenStdin: false,
    StdinOnce: false,
    Tty: false,
    WorkingDir: trusted ? "/workspace" : "/workspace/group",
  };
}

export function buildConnectorContainerOptions(
  runtime: SandboxDockerRuntime,
  profile: ConnectorRunnerProfile,
  request: ConnectorExecutionRequest,
): Docker.ContainerCreateOptions {
  return {
    AttachStderr: true,
    AttachStdin: false,
    AttachStdout: true,
    Cmd: [profile.binary, ...request.argv],
    Env: [
      `${profile.tokenVariable}=${request.accessToken}`,
      "HOME=/tmp",
      `HTTP_PROXY=${PROXY_URL}`,
      `HTTPS_PROXY=${PROXY_URL}`,
      "LANG=C.UTF-8",
      "NO_PROXY=localhost,127.0.0.1,sandbox-egress-proxy",
      `http_proxy=${PROXY_URL}`,
      `https_proxy=${PROXY_URL}`,
    ],
    HostConfig: {
      AutoRemove: false,
      CapDrop: ["ALL"],
      Init: true,
      Memory: profile.memoryBytes,
      Mounts: [
        volumeMount(runtime.workspaceVolume, "/workspace", request.workspaceId),
        // The copies a command attaches (#618): a volume of this container only, removed with it.
        // An empty source is an anonymous volume, which `remove({ v: true })` deletes with the container.
        ...(request.attachments === undefined ? [] : [{ Source: "", Target: CONNECTOR_ATTACHMENTS_DIRECTORY, Type: "volume" as const }]),
      ],
      NanoCpus: profile.nanoCpus,
      NetworkMode: runtime.egressNetwork,
      PidsLimit: profile.pidsLimit,
      Privileged: false,
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"],
      Tmpfs: { "/tmp": "rw,noexec,nosuid,size=64m,mode=1777" },
    },
    Image: runtime.image,
    Labels: {
      [profile.label]: "true",
      "dev.osinara.sandbox.project": runtime.project,
    },
    OpenStdin: false,
    StdinOnce: false,
    Tty: false,
    // The program attaches only files under its working directory: with copies, that is their folder alone.
    WorkingDir: request.attachments === undefined ? "/workspace" : CONNECTOR_ATTACHMENTS_DIRECTORY,
  };
}
