/**
 * Loading of the installed connectors (#596), once per process, before any core module reads them.
 *
 * Exports:
 * - `loadConnectors`: loads each connector separately and sorts it into loaded or failed.
 * - `LOADED_CONNECTORS`, `FAILED_CONNECTORS`: this process's result.
 * - `LoadedConnector`, `FailedConnector`, `ConnectorFailureReason`.
 *
 * Key constructs:
 * - The module awaits the loading at its top level, so the core's surfaces stay module-level constants:
 *   a module importing this one is evaluated after loading ends.
 * - Each connector's code is imported by its own `import()` inside its own `try`, so an error while its
 *   module is evaluated, like one thrown by its `load()`, takes down that connector only.
 * - A part that names something another connector already took (a tool, a schedule, a route, a service
 *   skill, a notice kind, the reminder-copy slot) fails the later connector in list order. A clash with
 *   the core's own names is a build defect each core slot rejects, and CI catches.
 * - A failed connector keeps its declaration: the core still answers its addresses, tells the model it is
 *   down and keeps its secrets from the model.
 *
 * Nothing the connectors' code reaches may import this module back: the loading would wait for itself.
 */
import { errorCauseFields } from "../lib/error-cause.js";
import type { ConnectorDeclaration, ConnectorRuntime, InstalledConnector } from "./host/contract.js";
import { INSTALLED_CONNECTORS } from "./installed.js";

export type ConnectorFailureReason = "invalid_runtime" | "load_error" | "name_conflict";

export interface LoadedConnector {
  readonly declaration: ConnectorDeclaration;
  readonly runtime: ConnectorRuntime;
}

export interface FailedConnector {
  readonly declaration: ConnectorDeclaration;
  readonly reason: ConnectorFailureReason;
}

class ConnectorRejected extends Error {
  constructor(readonly reason: Exclude<ConnectorFailureReason, "load_error">, message: string) {
    super(message);
  }
}

type NameKind = "notice kind" | "reminder copy" | "route" | "schedule" | "service skill" | "tool";

function routeKey(route: { readonly method: string; readonly path: string }): string {
  return `${route.method} ${route.path}`;
}

function uniqueWithin(kind: NameKind, names: readonly string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) throw new ConnectorRejected("invalid_runtime", `${kind} "${name}" is declared twice`);
    seen.add(name);
  }
}

function checkRuntime(declaration: ConnectorDeclaration, runtime: ConnectorRuntime): Map<NameKind, string[]> {
  const staticTools = (runtime.tools ?? []).map((tool) => tool.name);
  const dynamicTools = [...(runtime.dynamicTools?.names ?? [])];
  const toolNames = [...staticTools, ...dynamicTools];
  uniqueWithin("tool", toolNames);
  for (const tool of runtime.tools ?? []) {
    if (tool.zones.size === 0) throw new ConnectorRejected("invalid_runtime", `tool "${tool.name}" shows in no zone`);
  }
  for (const tool of runtime.tools ?? []) {
    const readsOnly = tool.child === "read" || tool.privateQuestion === "read";
    if (readsOnly && (tool.readActions ?? []).length === 0) {
      throw new ConnectorRejected("invalid_runtime", `tool "${tool.name}" has a reading view without readActions`);
    }
  }
  const own = new Set(toolNames);
  for (const name of Object.keys(runtime.approvalCards ?? {})) {
    if (!own.has(name)) throw new ConnectorRejected("invalid_runtime", `approval card for unknown tool "${name}"`);
  }
  for (const skill of runtime.serviceSkills ?? []) {
    const foreign = skill.tools.filter((name) => !own.has(name));
    if (foreign.length > 0) {
      throw new ConnectorRejected("invalid_runtime", `service skill "${skill.name}" names tools it does not own: ${foreign.join(", ")}`);
    }
  }
  const declaredRoutes = declaration.routePaths.map(routeKey).sort();
  const handledRoutes = (runtime.routes ?? []).map(routeKey).sort();
  if (declaredRoutes.join("\n") !== handledRoutes.join("\n")) {
    throw new ConnectorRejected("invalid_runtime", `routes handled (${handledRoutes.join(", ")}) differ from routePaths (${declaredRoutes.join(", ")})`);
  }
  if ((declaration.secretPatterns.length > 0) !== (runtime.capture !== undefined)) {
    throw new ConnectorRejected("invalid_runtime", "secretPatterns and capture must come together");
  }
  const schedules = (runtime.schedules ?? []).map((schedule) => schedule.name);
  const serviceSkills = (runtime.serviceSkills ?? []).map((skill) => skill.name);
  uniqueWithin("schedule", schedules);
  uniqueWithin("route", handledRoutes);
  uniqueWithin("service skill", serviceSkills);
  uniqueWithin("notice kind", declaration.noticeKinds);
  return new Map<NameKind, string[]>([
    ["notice kind", [...declaration.noticeKinds]],
    ["reminder copy", runtime.reminderCopy === undefined ? [] : ["reminderCopy"]],
    ["route", handledRoutes],
    ["schedule", schedules],
    ["service skill", serviceSkills],
    ["tool", toolNames],
  ]);
}

function logFailure(declaration: ConnectorDeclaration, reason: ConnectorFailureReason, error: unknown): void {
  console.error(JSON.stringify({
    code: "AGENT_CONNECTOR_LOAD_FAILED",
    connector: declaration.name,
    reason,
    ...errorCauseFields(error),
  }));
}

export async function loadConnectors(installed: readonly InstalledConnector[]): Promise<{
  failed: readonly FailedConnector[];
  loaded: readonly LoadedConnector[];
}> {
  const loaded: LoadedConnector[] = [];
  const failed: FailedConnector[] = [];
  const taken = new Map<string, string>();
  const connectorNames = new Set<string>();
  for (const { declaration, runtime: importRuntime } of installed) {
    try {
      if (connectorNames.has(declaration.name)) {
        throw new ConnectorRejected("name_conflict", `connector "${declaration.name}" is installed twice`);
      }
      connectorNames.add(declaration.name);
      const module = await importRuntime();
      const runtime = module.load();
      const names = checkRuntime(declaration, runtime);
      for (const [kind, values] of names) {
        for (const value of values) {
          const owner = taken.get(`${kind}:${value}`);
          if (owner !== undefined) throw new ConnectorRejected("name_conflict", `${kind} "${value}" already belongs to "${owner}"`);
        }
      }
      for (const [kind, values] of names) for (const value of values) taken.set(`${kind}:${value}`, declaration.name);
      loaded.push({ declaration, runtime });
    } catch (error) {
      const reason = error instanceof ConnectorRejected ? error.reason : "load_error";
      logFailure(declaration, reason, error);
      failed.push({ declaration, reason });
    }
  }
  console.info(JSON.stringify({
    code: "AGENT_CONNECTORS_LOADED",
    failed: failed.map(({ declaration, reason }) => ({ connector: declaration.name, reason })),
    loaded: loaded.map(({ declaration }) => declaration.name),
  }));
  return { failed, loaded };
}

const result = await loadConnectors(INSTALLED_CONNECTORS);

export const LOADED_CONNECTORS: readonly LoadedConnector[] = result.loaded;
export const FAILED_CONNECTORS: readonly FailedConnector[] = result.failed;
