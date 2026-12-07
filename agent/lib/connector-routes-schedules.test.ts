/**
 * Connectors' HTTP addresses and minute schedules join the core's (#596).
 *
 * Constructs covered:
 * - A loaded connector's routes and schedules run beside the core's, after them.
 * - A connector that failed to load answers each declared address with the 503 page, logs
 *   `AGENT_CONNECTOR_ROUTE_UNAVAILABLE`, and runs no schedule.
 * - An address or schedule named like the core's (or the health check) stops the start with
 *   `AGENT_CONNECTOR_CORE_NAME_CONFLICT`, for a failed connector's declared address too.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { FIXTURE_DECLARATION } from "../connectors/test-support/fixture/connector.js";
import { load } from "../connectors/test-support/fixture/runtime.js";
import type { LoadedConnector } from "../connectors/loaded-connectors.js";
import type { RuntimeSchedule } from "../runtime/scheduler.js";
import { HEALTH_ROUTE, type RouteContext, type RuntimeRoute } from "../runtime/server.js";
import { withConnectorRoutes, withConnectorSchedules } from "./connector-routes-schedules.js";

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

afterEach(() => vi.restoreAllMocks());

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

  it("refuses a connector address on the health check", () => {
    const declaration = { ...FIXTURE_DECLARATION, routePaths: [{ method: "GET" as const, path: HEALTH_ROUTE }] };

    expect(() => withConnectorRoutes([], { failed: [{ declaration, reason: "load_error" }], loaded: [] })).toThrow(
      expect.objectContaining({ code: "AGENT_CONNECTOR_CORE_NAME_CONFLICT" }),
    );
  });
});

describe("connector schedules", () => {
  it("adds a loaded connector's schedules after the core's", () => {
    const schedules = withConnectorSchedules([coreSchedule("reminder-dispatch")], [LOADED]);

    expect(schedules.map((schedule) => schedule.name)).toEqual(["reminder-dispatch", "fixture-poll"]);
  });

  it("refuses a schedule named like a core schedule", () => {
    expect(() => withConnectorSchedules([coreSchedule("fixture-poll")], [LOADED])).toThrow(
      expect.objectContaining({ code: "AGENT_CONNECTOR_CORE_NAME_CONFLICT", message: expect.stringContaining("fixture-poll") }),
    );
  });
});
