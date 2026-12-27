/**
 * The boundary between the core and the connectors (#596).
 *
 * Constructs covered:
 * 1. The core reaches the connectors only through `loaded-connectors.ts`, `declarations.ts` and the window
 *    `host/`; only these two modules import the installed list.
 * 2. A connector's code imports only its own folder, the window and packages; a sandbox-runner profile
 *    and what it imports stay inside its folder.
 * 3. A connector's SQL names only its declared tables (and the CTEs of the same file); migrations are history
 *    and are not checked.
 * 4. The core's code, the model's instructions and the service skills do not name a connector, except
 *    the listed texts about the outer world.
 * 5. The connector folders are exactly the installed list, each at `agent/connectors/<name>`.
 * 6. No connector tool is a group right: an unknown name would spoil a whole stored list.
 * 7. Nothing the window loads reaches the loader or a module that imports it, so loading cannot wait
 *    for itself; the window names everything it gives (no `export *`).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { OFFERED_EXTERNAL_SCHEDULE_CAPABILITIES } from "../lib/agent-schedules/external-agent-schedule-policy.js";
import { EXTERNAL_GROUP_CAPABILITY_CATALOG } from "../lib/tool-policy/group-tool-catalog.js";
import type { ConnectorDeclaration, ConnectorRuntime, InstalledConnector } from "./host/contract.js";
import { INSTALLED_CONNECTORS } from "./installed.js";
import { FIXTURE_CONNECTOR } from "./test-support/fixture/connector.js";

const ROOT = resolve(import.meta.dirname, "../..");
const CONNECTORS = "agent/connectors";
const NOT_CONNECTORS = new Set(["host", "test-support"]);
const CORE_ROOTS = ["agent", "scripts", "services"];
const CONNECTOR_NAMES = /google|gws|calendar[-_]mirror|bitrix/iu;

// Texts that name a connector for a reason other than the connector itself.
const PERMANENT_MENTIONS: Readonly<Record<string, string>> = {
  "agent/lib/memory-upgrade-ledger.integration.test.ts": "lists the migrations applied before the memory upgrade by their file names, which are history",
  "agent/lib/model-proxy.ts": "names Google as one of the outer hosts behind the proxy",
  "agent/lib/reminders/reminder-timezone-activation.ts":
    "reminders created from calendar events before #596 carry only `source: google_calendar` in the stored journal",
  "agent/lib/reminders/reminder-timezone-wait.integration.test.ts": "proves the stored `source: google_calendar` mark is still read",
  "agent/lib/telegram-content/telegram-content-description.ts": "`google_place_type` is a field of Telegram's venue",
  "scripts/provider-installer/install/address-proof.ts":
    "warns the person that Google sign-in refuses a bare IP address, before the address becomes one",
  "scripts/provider-installer/state/docker-resources.ts":
    "lists the production Docker volumes, a connector's among them; the infrastructure test checks them against the declarations",
  "services/sandbox-egress-proxy/public-dns-resolver.test.ts": "uses a Google host as an example of an outer address",
  "services/sandbox-egress-proxy/server-logging.test.ts": "uses a Google host as an example of an outer address",
  "services/sandbox-egress-proxy/server-site-meter.test.ts": "uses a Google host as an example of an outer address",
  "services/sandbox-runner/connector-profiles.ts": "lists the connectors' runner profiles, one line each",
};

// The modules of the connectors' folder the core may import: declarations as data, runtimes through the loader.
const ENTRANCES = [`${CONNECTORS}/declarations.ts`, `${CONNECTORS}/loaded-connectors.ts`];
// The sandbox runner's bundle takes each connector's program profile and nothing else of the connector.
const RUNNER_PROFILES = "services/sandbox-runner/connector-profiles.ts";
const RUNNER_PROFILE = new RegExp(`^${CONNECTORS}/[a-z0-9]+/runner-profile\\.ts$`, "u");


function walk(directory: string, accept: (path: string) => boolean): string[] {
  const absolute = join(ROOT, directory);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute).flatMap((entry) => {
    if (entry === "node_modules" || entry.startsWith(".")) return [];
    const path = `${directory}/${entry}`;
    return statSync(join(ROOT, path)).isDirectory() ? walk(path, accept) : accept(path) ? [path] : [];
  });
}

const isCode = (path: string): boolean => path.endsWith(".ts");
const isTest = (path: string): boolean => /\.test\.ts$/u.test(path);
const inConnectors = (path: string): boolean => path.startsWith(`${CONNECTORS}/`);

const SPECIFIER = /(?:^|[\s;])(?:import|export)\s+(type\s+)?(?:[^"'`;]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/gmu;

interface ImportEdge { readonly target: string; readonly typeOnly: boolean }

function imports(path: string): ImportEdge[] {
  const source = readFileSync(join(ROOT, path), "utf8");
  const edges: ImportEdge[] = [];
  for (const match of source.matchAll(SPECIFIER)) {
    const specifier = match[2] ?? match[3]!;
    if (!specifier.startsWith(".")) continue;
    const target = relative(ROOT, resolve(dirname(join(ROOT, path)), specifier)).replace(/\.js$/u, ".ts");
    edges.push({ target, typeOnly: match[1] !== undefined });
  }
  return edges;
}

function connectorFolders(): string[] {
  return readdirSync(join(ROOT, CONNECTORS)).filter((entry) => !NOT_CONNECTORS.has(entry)
    && statSync(join(ROOT, CONNECTORS, entry)).isDirectory());
}

async function connectorsUnderTest(): Promise<Array<{ declaration: ConnectorDeclaration; folder: string; runtime: ConnectorRuntime }>> {
  const all: Array<[InstalledConnector, string]> = [
    ...INSTALLED_CONNECTORS.map((connector): [InstalledConnector, string] => [connector, `${CONNECTORS}/${connector.declaration.name}`]),
    [FIXTURE_CONNECTOR, `${CONNECTORS}/test-support/fixture`],
  ];
  return await Promise.all(all.map(async ([connector, folder]) => ({
    declaration: connector.declaration,
    folder,
    runtime: (await connector.runtime()).load(),
  })));
}

function sqlTables(source: string): { ctes: Set<string>; named: Set<string> } {
  const ctes = new Set([...source.matchAll(/\b([a-z_][a-z0-9_]*)\s+AS\s+(?:NOT\s+)?(?:MATERIALIZED\s+)?\(/gu)].map((match) => match[1]!));
  const named = new Set<string>();
  // After FROM or JOIN a name followed by "(" is a function such as unnest(); after INSERT INTO it is the column list.
  for (const match of source.matchAll(/\b(?:FROM|JOIN)\s+(?:LATERAL\s+|ONLY\s+)?([a-z_][a-z0-9_]*)(\s*\()?/gu)) {
    if (match[2] === undefined) named.add(match[1]!);
  }
  for (const match of source.matchAll(/\b(?:UPDATE|INSERT INTO|DELETE FROM)\s+(?:ONLY\s+)?([a-z_][a-z0-9_]*)/gu)) named.add(match[1]!);
  return { ctes, named };
}

describe("connector boundary", () => {
  const core = CORE_ROOTS.flatMap((root) => walk(root, isCode)).filter((path) => !inConnectors(path));

  it("1. lets the core reach connectors only through the loader and the window", () => {
    const crossings = core.flatMap((path) => imports(path)
      .filter(({ target }) => inConnectors(target))
      .filter(({ target }) => !ENTRANCES.includes(target) && !target.startsWith(`${CONNECTORS}/host/`))
      .filter(({ target }) => !(path === RUNNER_PROFILES && RUNNER_PROFILE.test(target)))
      // The core's tests exercise its slots with the test-only connectors; its code never reaches them.
      .filter(({ target }) => !(isTest(path) && target.startsWith(`${CONNECTORS}/test-support/`)))
      .map(({ target }) => `${path} -> ${target}`));
    const installedReaders = walk(CONNECTORS, isCode).filter((path) => !isTest(path))
      .filter((path) => imports(path).some(({ target }) => target === `${CONNECTORS}/installed.ts`));
    expect(crossings).toEqual([]);
    expect(installedReaders.sort()).toEqual([...ENTRANCES].sort());
  });

  it("2. keeps a connector's code inside its folder, the window and packages", async () => {
    const folders = [...connectorFolders().map((name) => `${CONNECTORS}/${name}`), `${CONNECTORS}/test-support`];
    const crossings = folders.flatMap((folder) => walk(folder, isCode).filter((path) => !isTest(path))
      .flatMap((path) => imports(path)
        .filter(({ target }) => !target.startsWith(`${folder}/`) && !target.startsWith(`${CONNECTORS}/host/`))
        .map(({ target }) => `${path} -> ${target}`)));
    const runnerCrossings = folders.flatMap((folder) => {
      const profile = `${folder}/runner-profile.ts`;
      if (!existsSync(join(ROOT, profile))) return [];
      const seen = new Set<string>();
      const queue = [profile];
      const outside: string[] = [];
      while (queue.length > 0) {
        const path = queue.pop()!;
        if (seen.has(path)) continue;
        seen.add(path);
        for (const { target, typeOnly } of imports(path)) {
          if (typeOnly) continue;
          if (target.startsWith(`${folder}/`)) queue.push(target);
          else outside.push(`${path} -> ${target}`);
        }
      }
      return outside;
    });
    expect(crossings).toEqual([]);
    expect(runnerCrossings).toEqual([]);
  });

  it("3. lets a connector's SQL name only its own tables", async () => {
    const foreign = (await connectorsUnderTest()).flatMap(({ declaration, folder }) => {
      const own = new Set(declaration.tables);
      return walk(folder, isCode).filter((path) => !isTest(path)).flatMap((path) => {
        const { ctes, named } = sqlTables(readFileSync(join(ROOT, path), "utf8"));
        return [...named].filter((table) => !own.has(table) && !ctes.has(table)).map((table) => `${path}: ${table}`);
      });
    });
    expect(foreign).toEqual([]);
  });

  it("3a. reads tables out of SQL the way the boundary needs", () => {
    const { ctes, named } = sqlTables(`
      WITH due AS (SELECT id FROM fixture_links JOIN LATERAL unnest($1::text[]) AS item(value) ON true)
      UPDATE reminders SET status = 'x' FROM due WHERE reminders.id = due.id;
      INSERT INTO audit_events (id) SELECT id FROM jsonb_array_elements($2);
      DELETE FROM fixture_links WHERE id IN (SELECT id FROM (VALUES (1)) AS v(id));`);
    expect([...named].sort()).toEqual(["audit_events", "due", "fixture_links", "reminders"]);
    expect(ctes.has("due")).toBe(true);
  });

  it("4. keeps connector names out of the core, the model's instructions and the service skills", () => {
    const scope = [
      ...core,
      ...walk("agent", (path) => path.endsWith(".md")).filter((path) => !inConnectors(path)),
      ...walk("config/service-skills", () => true),
    ];
    const naming = scope.filter((path) => CONNECTOR_NAMES.test(readFileSync(join(ROOT, path), "utf8")));
    const unexplained = naming.filter((path) => PERMANENT_MENTIONS[path] === undefined);
    // An exception whose file no longer names a connector leaves the list, so it never hides a new mention.
    const stale = Object.keys(PERMANENT_MENTIONS).filter((path) => !naming.includes(path));
    expect(unexplained).toEqual([]);
    expect(stale).toEqual([]);
  });

  it("5. has exactly one folder per installed connector", () => {
    expect(connectorFolders().sort()).toEqual(INSTALLED_CONNECTORS.map(({ declaration }) => declaration.name).sort());
    expect(INSTALLED_CONNECTORS.filter(({ declaration, folder }) => folder !== `${CONNECTORS}/${declaration.name}`)).toEqual([]);
  });

  it("6. keeps connector tools out of the rights stored for groups and their scenarios", async () => {
    const rights = new Set<string>([...EXTERNAL_GROUP_CAPABILITY_CATALOG, ...OFFERED_EXTERNAL_SCHEDULE_CAPABILITIES]
      .map((right) => (typeof right === "string" ? right : right.name)));
    const tools = (await connectorsUnderTest()).flatMap(({ runtime }) => [
      ...(runtime.tools ?? []).map(({ name }) => name),
      ...(runtime.dynamicTools?.names ?? []),
    ]);
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.filter((name) => rights.has(name))).toEqual([]);
  });

  it("7. keeps the window from reaching what reads the loaded connectors", () => {
    // Reaching the loader or a module that imports it from the window would make the loading wait for itself.
    const loader = `${CONNECTORS}/loaded-connectors.ts`;
    const readers = new Set([loader, ...core.filter((path) => !isTest(path))
      .filter((path) => imports(path).some(({ target, typeOnly }) => !typeOnly && target === loader))]);
    const host = walk(`${CONNECTORS}/host`, isCode).filter((path) => !isTest(path));
    const seen = new Set<string>();
    const queue = [...host];
    const reached: string[] = [];
    while (queue.length > 0) {
      const path = queue.pop()!;
      if (seen.has(path) || !existsSync(join(ROOT, path))) continue;
      seen.add(path);
      if (readers.has(path)) reached.push(path);
      for (const { target, typeOnly } of imports(path)) if (!typeOnly) queue.push(target);
    }
    const reexportAll = host.filter((path) => /^\s*export\s+\*/mu.test(readFileSync(join(ROOT, path), "utf8")));
    expect(readers.size).toBeGreaterThan(1);
    expect(reached).toEqual([]);
    expect(reexportAll).toEqual([]);
  });
});
