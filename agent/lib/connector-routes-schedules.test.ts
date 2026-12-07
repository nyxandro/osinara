/**
 * Connectors' HTTP addresses and minute schedules join the core's (#596).
 *
 * Constructs covered:
 * - A loaded connector's routes and schedules run beside the core's, after them.
 * - A connector that failed to load answers each declared address with the 503 page, logs
 *   `AGENT_CONNECTOR_ROUTE_UNAVAILABLE`, and runs no schedule.
 * - An address or schedule named like the core's (or the health check) stops the start with
 *   `AGENT_CONNECTOR_CORE_NAME_CONFLICT`, for a failed connector's declared address too.
 * - A failed connector's 503 page never lands on an address already served: the loaded connector keeps
 *   its handler, and failed connectors sharing an address get one page (no duplicate route at start).
 * - While a connector is down since start, its load failure is logged again every five minutes, so the alert
 *   on it holds until a start brings it up; nothing is repeated when every connector loaded.
 * - A connector's task runs inside the release's admission gate and reports `AGENT_SCHEDULE_TICK` under its
 *   own name only after its work completed: never when the gate kept the work out, never when it failed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const admission = vi.hoisted(() => ({ admit: true }));
vi.mock("./runtime-maintenance.js", () => ({
  // Stands in for the gate: while a release drains, it returns null without running the work.
  withRuntimeAdmission: async (_kind: string, work: (id: string) => Promise<unknown>) => (admission.admit ? work("admission") : null),
}));

import { FIXTURE_DECLARATION } from "../connectors/test-support/fixture/connector.js";
import { load } from "../connectors/test-support/fixture/runtime.js";
import type { LoadedConnector } from "../connectors/loaded-connectors.js";
import type { ConnectorRuntime } from "../connectors/host/contract.js";
import type { RuntimeSchedule } from "../runtime/scheduler.js";
import { HEALTH_ROUTE, type RouteContext, type RuntimeRoute } from "../runtime/server.js";
import { withConnectorRoutes, withConnectorSchedules } from "./connector-routes-schedules.js";
import { SCHEDULE_HEARTBEAT_CODE } from "./schedule-heartbeat.js";

const FIXTURE_PATH = "/v1/fixture/callback";
const CONTEXT: RouteContext = { waitUntil: () => undefined };
const coreRoute = (method: "GET" | "POST", path: string): RuntimeRoute => ({
  handle: async () => new Response("core"),
  method,
  path,
});
const coreSchedule = (name: string): RuntimeSchedule => ({ cron: "* * * * *", name, run: () => undefined });
const LOADED: LoadedConnector = {
  declaration: FIXTURE_DECLARATION,
  folder: "/app/agent/connectors/test-support/fixture",
  runtime: load(),
  skills: [],
};
const FAILED = { declaration: FIXTURE_DECLARATION, reason: "load_error" as const };

afterEach(() => {
  admission.admit = true;
  vi.restoreAllMocks();
});

/** The one task of a connector whose work is `work`, as the scheduler would get it. */
function connectorTask(work: () => Promise<void>): RuntimeSchedule {
  const runtime: ConnectorRuntime = { schedules: [{ cron: "* * * * *", name: "fixture-poll", run: work }] };
  return withConnectorSchedules([], { failed: [], loaded: [{ ...LOADED, runtime }] })[0]!;
}

/** Runs one minute of the task and returns what it handed the scheduler to wait for. */
function runMinute(task: RuntimeSchedule): Promise<unknown> {
  const waited: Promise<unknown>[] = [];
  task.run({ waitUntil: (work) => waited.push(work) });
  expect(waited).toHaveLength(1);
  return waited[0]!;
}

const ticks = (info: { mock: { calls: unknown[][] } }) =>
  info.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>).filter((line) => line.code === SCHEDULE_HEARTBEAT_CODE);

describe("connector routes", () => {
  it("adds a loaded connector's routes after the core's", () => {
    const routes = withConnectorRoutes([coreRoute("POST", "/v1/telegram")], { failed: [], loaded: [LOADED] });

    expect(routes.map((route) => `${route.method} ${route.path}`)).toEqual(["POST /v1/telegram", `GET ${FIXTURE_PATH}`]);
  });

  it("answers a failed connector's address with the 503 page and logs it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const routes = withConnectorRoutes([coreRoute("POST", "/v1/telegram")], { failed: [FAILED], loaded: [] });
    const route = routes.find((candidate) => candidate.path === FIXTURE_PATH);

    const response = await route!.handle(new Request(`http://127.0.0.1${FIXTURE_PATH}?code=one-time`), CONTEXT);

    expect(route!.method).toBe("GET");
    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const page = await response.text();
    expect(page).toContain(FIXTURE_DECLARATION.title);
    expect(page).toContain("AGENT_CONNECTOR_UNAVAILABLE");
    expect(page).not.toContain("one-time");
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({
      code: "AGENT_CONNECTOR_ROUTE_UNAVAILABLE",
      connector: "fixture",
      method: "GET",
      path: FIXTURE_PATH,
      reason: "load_error",
    });
  });

  it.each([
    ["a loaded connector's route", { failed: [], loaded: [LOADED] }],
    ["a failed connector's declared address", { failed: [FAILED], loaded: [] }],
  ])("refuses %s named like a core route", (_case, connectors) => {
    expect(() => withConnectorRoutes([coreRoute("GET", FIXTURE_PATH)], connectors)).toThrow(
      expect.objectContaining({ code: "AGENT_CONNECTOR_CORE_NAME_CONFLICT", message: expect.stringContaining(`GET ${FIXTURE_PATH}`) }),
    );
  });

  it.each([
    ["a loaded connector serves", { failed: [FAILED], loaded: [LOADED] }, "fixture"],
    ["another failed connector declares", { failed: [FAILED, { ...FAILED, reason: "name_conflict" as const }], loaded: [] }, null],
  ])("puts no 503 page on an address %s", async (_case, connectors, body) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const routes = withConnectorRoutes([coreRoute("POST", "/v1/telegram")], connectors);
    const served = routes.filter((route) => route.path === FIXTURE_PATH);

    expect(routes.map((route) => `${route.method} ${route.path}`)).toEqual(["POST /v1/telegram", `GET ${FIXTURE_PATH}`]);
    const response = await served[0]!.handle(new Request(`http://127.0.0.1${FIXTURE_PATH}`), CONTEXT);
    if (body === null) expect(response.status).toBe(503);
    else expect(await response.text()).toBe(body);
  });

  it("refuses a connector address on the health check", () => {
    const declaration = { ...FIXTURE_DECLARATION, routePaths: [{ method: "GET" as const, path: HEALTH_ROUTE }] };

    expect(() => withConnectorRoutes([], { failed: [{ declaration, reason: "load_error" }], loaded: [] })).toThrow(
      expect.objectContaining({ code: "AGENT_CONNECTOR_CORE_NAME_CONFLICT" }),
    );
  });
});

describe("connector schedules", () => {
  it("adds a loaded connector's schedules after the core's", () => {
    const schedules = withConnectorSchedules([coreSchedule("reminder-dispatch")], { failed: [], loaded: [LOADED] });

    expect(schedules.map((schedule) => schedule.name)).toEqual(["reminder-dispatch", "fixture-poll"]);
  });

  it("refuses a schedule named like a core schedule", () => {
    expect(() => withConnectorSchedules([coreSchedule("fixture-poll")], { failed: [], loaded: [LOADED] })).toThrow(
      expect.objectContaining({ code: "AGENT_CONNECTOR_CORE_NAME_CONFLICT", message: expect.stringContaining("fixture-poll") }),
    );
  });

  it("logs a failed connector's load failure again every five minutes while it is down", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const schedules = withConnectorSchedules([coreSchedule("reminder-dispatch")], { failed: [FAILED], loaded: [] });

    expect(schedules.map(({ cron, name }) => ({ cron, name }))).toEqual([
      { cron: "* * * * *", name: "reminder-dispatch" },
      { cron: "*/5 * * * *", name: "connector-load-failed" },
    ]);
    schedules[1]!.run({ waitUntil: () => undefined });
    expect(error.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { code: "AGENT_CONNECTOR_LOAD_FAILED", connector: "fixture", reason: "load_error", repeated: true },
    ]);
    expect(withConnectorSchedules([], { failed: [], loaded: [LOADED] }).map(({ name }) => name)).toEqual(["fixture-poll"]);
  });

  it("refuses a connector schedule named like the repeated failure", () => {
    const runtime: ConnectorRuntime = { schedules: [{ cron: "* * * * *", name: "connector-load-failed", run: async () => undefined }] };

    expect(() => withConnectorSchedules([], { failed: [], loaded: [{ ...LOADED, runtime }] })).toThrow(
      expect.objectContaining({ code: "AGENT_CONNECTOR_CORE_NAME_CONFLICT" }),
    );
  });

  it("reports the heartbeat under the task's own name after its work completed", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const order: string[] = [];
    info.mockImplementation(() => order.push("tick"));

    await runMinute(connectorTask(async () => {
      order.push("work");
    }));

    expect(order).toEqual(["work", "tick"]);
    expect(ticks(info)).toEqual([{ code: SCHEDULE_HEARTBEAT_CODE, schedule: "fixture-poll" }]);
  });

  it("stays silent while the release's gate keeps the work out", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const work = vi.fn(async () => undefined);
    admission.admit = false;

    await runMinute(connectorTask(work));

    // A frozen application must not look healthy: the missing line is what the hub alerts on.
    expect(work).not.toHaveBeenCalled();
    expect(ticks(info)).toEqual([]);
  });

  it("stays silent and hands the failure to the scheduler when the work fails", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const failure = new Error("mirror failed");

    await expect(runMinute(connectorTask(async () => {
      throw failure;
    }))).rejects.toBe(failure);

    expect(ticks(info)).toEqual([]);
  });
});
