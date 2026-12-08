/**
 * Connector infrastructure contract tests (#596).
 *
 * A connector brings pieces that live outside its folder: a volume for its data, an exact address in
 * nginx, a program in the image, environment variables, a minute task the hub watches. Adding or cutting
 * out a connector must neither forget such a piece nor leave one behind: a volume nobody owns keeps a
 * person's data on disk and in every backup, a forgotten backup line breaks the release on a volume that
 * is gone. Each closed set is read from its file as text, like the alert rules, and compared both ways.
 *
 * Constructs covered:
 * - Every element of a set is the core's (listed here with its reason) or declared in `infra` by an
 *   installed connector; every declared element is in every file of its kind.
 * - Volumes: the agent service and the top-level volumes of both compose files, the exact list the release
 *   checks, the durable volumes the backup copies, the installer's production resources. Production
 *   volumes are named `osinara-production-<key>`, which the backup and the installer rely on.
 * - Exact nginx locations, and `/opt/osinara/*` programs of the image.
 * - A connector's variables reach the agent service of both compose files, and its volume is mounted in the
 *   agent at `/app/<volume>` there and in the release's exact list, which the deploy tests' fixtures follow.
 * - Every connector file the Dockerfile or a package script names exists: a cut-out connector's install
 *   step would otherwise break only the image build.
 * - Heartbeat alerts on the hub: each core minute dispatcher and each connector task has exactly one,
 *   and none is left watching a task that is gone.
 * - A mismatch names the file and the element: an unowned volume, a backup line a cut-out connector
 *   left behind, a task with no heartbeat rule, a rule whose task was cut out.
 * - With no connector installed every check still holds: an empty kind is not a failure.
 */
import { existsSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { CONNECTOR_DECLARATIONS } from "../agent/connectors/declarations.js";
import type { ConnectorDeclaration } from "../agent/connectors/host/contract.js";
import { FAILED_CONNECTORS, LOADED_CONNECTORS } from "../agent/connectors/loaded-connectors.js";
import { FIXTURE_DECLARATION } from "../agent/connectors/test-support/fixture/connector.js";

const projectRoot = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, projectRoot), "utf8");

const PRODUCTION_PREFIX = "osinara-production-";

type Kind = "nginxLocations" | "programs" | "volumes";

interface ClosedSet {
  readonly elements: readonly string[];
  readonly file: string;
  readonly kind: Kind;
}

type Owners = Readonly<Record<Kind, Readonly<Record<string, string>>>>;

/** What the core itself owns, each with the reason it is the core's and no connector's. */
const CORE: Owners = {
  nginxLocations: {
    "/v1/health": "the health check Docker and the edge read",
    "/v1/telegram": "the Telegram webhook, the one public user channel",
  },
  programs: {},
  volumes: {
    "app-network": "network between the edge and the agent (installer resource)",
    "edge-frontend": "network of the public edge (installer resource)",
    "memory-embedding-model-e5": "model files of the memory search service",
    "network-access": "sites the sandboxes may open; the agent writes it, the egress proxy reads it",
    "osinara-tls-traefik-data": "certificates of the TLS edge (installer resource)",
    "postgres-data": "the application database",
    "sandbox-control": "network between the agent and the sandbox runner (installer resource)",
    "sandbox-egress": "network of the sandboxes' egress proxy (installer resource)",
    "tool-environments": "tool environments of the sandboxes",
    "workspace-data": "files of every workspace",
  },
};

/** Every element of every set that is neither the core's nor declared by a connector, and every declared element a file lacks. */
function infrastructureMismatches(
  sets: readonly ClosedSet[],
  core: Owners,
  connectors: readonly ConnectorDeclaration[],
): string[] {
  const declared = (kind: Kind) => connectors.flatMap((connector) => connector.infra[kind].map((element) => ({ connector: connector.name, element })));
  const mismatches: string[] = [];
  for (const set of sets) {
    for (const element of set.elements) {
      const owned = element in core[set.kind] || declared(set.kind).some((entry) => entry.element === element);
      if (!owned) mismatches.push(`${set.file}: ${set.kind} "${element}" belongs neither to the core nor to an installed connector`);
    }
    for (const { connector, element } of declared(set.kind)) {
      if (!set.elements.includes(element)) mismatches.push(`${set.file}: ${set.kind} "${element}" of connector "${connector}" is missing`);
    }
  }
  return mismatches;
}

/** The core's minute dispatchers the hub watches, each with what stops when it does. */
const CORE_HEARTBEATS: Readonly<Record<string, string>> = {
  "agent-schedule-check-dispatch": "monitors are no longer checked",
  "agent-schedule-dispatch": "scheduled scenarios no longer start",
  "memory-review-dispatch": "group memory review and incident delivery stop",
  "reminder-dispatch": "reminders are no longer delivered",
};

/**
 * Heartbeat rules compared with the tasks both ways: a task with no rule or with two, and a rule
 * watching a task that neither the core nor an installed connector has.
 */
function heartbeatMismatches(tasks: readonly string[], metricRules: string): string[] {
  const watched = metricRules
    .split(/^ *- alert: /mu)
    .filter((block) => block.startsWith("OsinaraSchedulerHeartbeatMissing\n"))
    .map((block) => {
      const query = /osinara_schedule_tick_1m\{schedule="([^"]+)"\}/u.exec(block)?.[1];
      const label = /^ +schedule: (\S+)$/mu.exec(block)?.[1];
      // A rule whose query and label name different tasks watches neither reliably.
      return query !== undefined && query === label ? query : `unreadable rule (${query ?? "?"} / ${label ?? "?"})`;
    });
  const expected = [...Object.keys(CORE_HEARTBEATS), ...tasks];
  const count = (task: string) => watched.filter((name) => name === task).length;
  return [
    ...expected.filter((task) => count(task) !== 1).map((task) => `task "${task}" has ${count(task)} heartbeat rules instead of 1`),
    ...[...new Set(watched)].filter((name) => !expected.includes(name)).map((name) => `heartbeat rule "${name}" watches no task of the core or of an installed connector`),
  ];
}

/** The block of one service, up to the next service at the same indentation. */
function serviceBlock(compose: string, service: string): string {
  const start = compose.indexOf(`\n  ${service}:\n`);
  if (start === -1) throw new Error(`service ${service} is missing`);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-zA-Z0-9._-]+:\n/u);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

/** Lines of one key's list or mapping inside a block, at the given indentation of the key. */
function keyLines(block: string, key: string, indent: number): string[] {
  const lines = block.split("\n");
  const start = lines.findIndex((line) => line === `${" ".repeat(indent)}${key}:`);
  if (start === -1) return [];
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && !line.startsWith(" ".repeat(indent + 1))) break;
    body.push(line);
  }
  return body;
}

/** Named volumes the agent service mounts; a host path (`./`, `/`) is not a volume. */
function agentVolumes(file: string): string[] {
  return keyLines(serviceBlock(read(file), "agent"), "volumes", 4)
    .map((line) => /^ {6}- ([^:]+):/u.exec(line)?.[1])
    .filter((source): source is string => source !== undefined && /^[a-z0-9][a-z0-9_.-]*$/u.test(source));
}

/** The top-level volumes of a compose file, key → its `name:` when it has one. */
function topLevelVolumes(file: string): Map<string, string | undefined> {
  const volumes = new Map<string, string | undefined>();
  let key: string | undefined;
  for (const line of keyLines(read(file), "volumes", 0)) {
    const declared = /^ {2}([a-z0-9][a-z0-9_.-]*):\s*$/u.exec(line)?.[1];
    if (declared !== undefined) {
      key = declared;
      volumes.set(key, undefined);
      continue;
    }
    const name = /^ {4}name: (\S+)$/u.exec(line)?.[1];
    if (name !== undefined && key !== undefined) volumes.set(key, name);
  }
  return volumes;
}

const unprefixed = (name: string) => (name.startsWith(PRODUCTION_PREFIX) ? name.slice(PRODUCTION_PREFIX.length) : name);

function releaseVolumes(): string[] {
  return [...read("scripts/production-deploy/release.sh").matchAll(/\{service: "[^"]+", type: "volume", source: "([^"]+)"/gu)]
    .map((match) => match[1]!);
}

function backupVolumes(): string[] {
  const bindings = /DURABLE_VOLUME_BINDINGS=\(\n([\s\S]*?)\n\)/u.exec(read("scripts/production-deploy/backup.sh"))?.[1] ?? "";
  return [...bindings.matchAll(/"([^"|]+)\|([^"]+)"/gu)].map((match) => {
    // The backup names the production volume and its compose key; the two must agree.
    expect(match[1], "backup.sh pairs a production volume with another key").toBe(`${PRODUCTION_PREFIX}${match[2]}`);
    return match[2]!;
  });
}

function installerResources(): string[] {
  const list = /const PRODUCTION_DOCKER_RESOURCES = \[\n([\s\S]*?)\n\] as const;/u
    .exec(read("scripts/provider-installer/production-host-operations.ts"))?.[1] ?? "";
  return [...list.matchAll(/"([^"]+)"/gu)].map((match) => unprefixed(match[1]!));
}

function repositorySets(): ClosedSet[] {
  return [
    { elements: agentVolumes("compose.yaml"), file: "compose.yaml (agent)", kind: "volumes" },
    { elements: agentVolumes("compose.production.yaml"), file: "compose.production.yaml (agent)", kind: "volumes" },
    { elements: [...topLevelVolumes("compose.yaml").keys()], file: "compose.yaml (volumes)", kind: "volumes" },
    { elements: [...topLevelVolumes("compose.production.yaml").keys()], file: "compose.production.yaml (volumes)", kind: "volumes" },
    { elements: releaseVolumes(), file: "scripts/production-deploy/release.sh", kind: "volumes" },
    { elements: backupVolumes(), file: "scripts/production-deploy/backup.sh", kind: "volumes" },
    { elements: installerResources(), file: "scripts/provider-installer/production-host-operations.ts", kind: "volumes" },
    {
      elements: [...read("infra/nginx.conf").matchAll(/^\s*location = (\S+) \{/gmu)].map((match) => match[1]!),
      file: "infra/nginx.conf",
      kind: "nginxLocations",
    },
    {
      elements: [...new Set([...read("Dockerfile").matchAll(/\/opt\/osinara\/[A-Za-z0-9._-]+/gu)].map((match) => match[0]))],
      file: "Dockerfile",
      kind: "programs",
    },
  ];
}

/** A connector with a piece in each kind, independent of which connectors are installed. */
const WITH_INFRA: ConnectorDeclaration = {
  ...FIXTURE_DECLARATION,
  infra: { environment: ["FIXTURE_TOKEN"], nginxLocations: ["/v1/fixture/callback"], programs: ["/opt/osinara/fixture"], volumes: ["fixture-data"] },
};

describe("comparing a set with its owners", () => {
  it("names the file of a volume nobody owns", () => {
    const sets: ClosedSet[] = [{ elements: ["workspace-data", "stray-data"], file: "compose.yaml (agent)", kind: "volumes" }];

    expect(infrastructureMismatches(sets, CORE, [])).toEqual([
      'compose.yaml (agent): volumes "stray-data" belongs neither to the core nor to an installed connector',
    ]);
  });

  it("names backup.sh when a cut-out connector's volume stayed only there", () => {
    const volume = WITH_INFRA.infra.volumes[0]!;
    const sets: ClosedSet[] = [
      { elements: ["workspace-data"], file: "compose.yaml (agent)", kind: "volumes" },
      { elements: ["workspace-data", volume], file: "scripts/production-deploy/backup.sh", kind: "volumes" },
    ];

    expect(infrastructureMismatches(sets, CORE, [])).toEqual([
      `scripts/production-deploy/backup.sh: volumes "${volume}" belongs neither to the core nor to an installed connector`,
    ]);
  });

  it("names the file that lacks a piece an installed connector declares", () => {
    const location = WITH_INFRA.infra.nginxLocations[0]!;
    const sets: ClosedSet[] = [{ elements: ["/v1/telegram", "/v1/health"], file: "infra/nginx.conf", kind: "nginxLocations" }];

    expect(infrastructureMismatches(sets, CORE, [WITH_INFRA])).toEqual([
      `infra/nginx.conf: nginxLocations "${location}" of connector "fixture" is missing`,
    ]);
  });

  /** Heartbeat rules for the given task names, as the metric rules file writes them. */
  const heartbeatRules = (tasks: readonly string[]) => tasks.map((task) => [
    "      - alert: OsinaraSchedulerHeartbeatMissing",
    "        expr: >-",
    `          absent_over_time(osinara_schedule_tick_1m{schedule="${task}"}[5m])`,
    "        labels:",
    `          schedule: ${task}`,
    "",
  ].join("\n")).join("\n");
  const CORE_TASKS = Object.keys(CORE_HEARTBEATS);

  it("names a connector task that has no heartbeat alert", () => {
    expect(heartbeatMismatches(["fixture-poll"], heartbeatRules(CORE_TASKS))).toEqual([
      'task "fixture-poll" has 0 heartbeat rules instead of 1',
    ]);
  });

  it("names a heartbeat rule left behind by a cut-out connector", () => {
    expect(heartbeatMismatches([], heartbeatRules([...CORE_TASKS, "calendar-mirror"]))).toEqual([
      'heartbeat rule "calendar-mirror" watches no task of the core or of an installed connector',
    ]);
  });
});

describe("the repository's infrastructure", () => {
  it("reads every set that has an owner", () => {
    // A file reformatted past the reader would otherwise pass as an empty set. A kind nobody owns
    // (no core program, no connector declaring one) is empty by right.
    for (const set of repositorySets()) {
      const expected = Object.keys(CORE[set.kind]).length + CONNECTOR_DECLARATIONS.flatMap((connector) => connector.infra[set.kind]).length;
      if (expected > 0) expect(set.elements.length, set.file).toBeGreaterThan(0);
    }
  });

  it("owns every volume, exact address and program, and lacks none an installed connector declares", () => {
    expect(infrastructureMismatches(repositorySets(), CORE, CONNECTOR_DECLARATIONS)).toEqual([]);
  });

  it("names every production volume after its key, as the backup and the installer expect", () => {
    for (const [key, name] of topLevelVolumes("compose.production.yaml")) {
      expect(name, `compose.production.yaml volume ${key}`).toBe(`${PRODUCTION_PREFIX}${key}`);
    }
  });

  it("passes each connector variable to the agent service of both compose files", () => {
    for (const file of ["compose.yaml", "compose.production.yaml"]) {
      const environment = keyLines(serviceBlock(read(file), "agent"), "environment", 4).join("\n");
      for (const connector of CONNECTOR_DECLARATIONS) {
        for (const variable of connector.infra.environment) {
          expect(environment, `${file}: ${variable} of connector "${connector.name}"`).toMatch(new RegExp(`^ {6}${variable}:`, "mu"));
        }
      }
    }
  });

  it("mounts each connector volume in the agent at /app/<volume>", () => {
    const release = read("scripts/production-deploy/release.sh");
    for (const volume of CONNECTOR_DECLARATIONS.flatMap((connector) => connector.infra.volumes)) {
      for (const file of ["compose.yaml", "compose.production.yaml"]) {
        expect(serviceBlock(read(file), "agent"), `${file}: ${volume}`).toContain(`\n      - ${volume}:/app/${volume}\n`);
      }
      expect(release, `release.sh: ${volume}`).toContain(
        `{service: "agent", type: "volume", source: "${volume}", target: "/app/${volume}"}`,
      );
    }
  });

  it("names only connector files that exist in the Dockerfile and the package scripts", () => {
    const scripts = Object.values((JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts).join("\n");
    for (const [file, text] of [["Dockerfile", read("Dockerfile")], ["package.json", scripts]] as const) {
      const missing = [...new Set([...text.matchAll(/agent\/connectors\/[A-Za-z0-9._/-]+/gu)].map((match) => match[0]))]
        .filter((path) => !existsSync(new URL(path, projectRoot)));
      expect(missing, file).toEqual([]);
    }
  });

  it("watches each core dispatcher and each connector task with exactly one heartbeat alert", () => {
    // A failed connector's tasks are unknown here, and its rule would read as left behind.
    expect(FAILED_CONNECTORS).toEqual([]);
    const tasks = LOADED_CONNECTORS.flatMap((connector) => (connector.runtime.schedules ?? []).map((schedule) => schedule.name));

    expect(heartbeatMismatches(tasks, read("infra/monitoring/rules/metrics/osinara.yaml"))).toEqual([]);
  });
});
