/**
 * Loading of connectors (#596).
 *
 * Constructs covered:
 * - A connector whose module fails while it is evaluated, or whose `load()` throws, fails alone: the
 *   others load, and `AGENT_CONNECTOR_LOAD_FAILED` names it.
 * - A part named the same as another connector's fails the later connector (`name_conflict`), a skill of its
 *   folder included.
 * - A runtime that does not match its declaration or its folder fails (`invalid_runtime`): routes, secret
 *   capture, a reading view without its reading actions, a tool in no zone, a card of a foreign tool, service
 *   skills other than the folder's.
 * - One summary line per loading.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { defineTool } from "./host/tools.js";
import type { ConnectorRuntime, InstalledConnector } from "./host/contract.js";
import { defineConnector } from "./host/contract.js";
import { loadConnectors } from "./loaded-connectors.js";
import { FIXTURE_CONNECTOR } from "./test-support/fixture/connector.js";

// A folder without skills; the two others hold one skill or one service skill each.
const BARE_FOLDER = "agent/connectors/test-support";
const SKILL_FOLDER = "agent/connectors/test-support/core-skill-name";
const PROCEDURE_FOLDER = "agent/connectors/test-support/core-service-skill-name";

function connector(
  name: string,
  runtime: () => ConnectorRuntime,
  declaration: Partial<Parameters<typeof defineConnector>[0]> = {},
  folder = BARE_FOLDER,
): InstalledConnector {
  return {
    declaration: defineConnector({
      approvalConsequences: [],
      infra: { environment: [], nginxLocations: [], programs: [], volumes: [] },
      name,
      noticeKinds: [],
      promptLines: {},
      routePaths: [],
      secretPatterns: [],
      tables: [],
      title: name,
      ...declaration,
    }),
    folder,
    runtime: async () => ({ load: runtime }),
  };
}

const tool = {
  child: "none",
  definition: defineTool({ description: "Test tool.", execute: () => null, inputSchema: z.object({}).strict() }),
  privateQuestion: "none",
  scenario: false,
} as const;

const mailCheck: NonNullable<ConnectorRuntime["mailCheck"]> = {
  look: async () => ({ kind: "quiet", position: {} }),
  refusal: () => null,
  start: async () => ({ kind: "ready", latest: [], matchesLastWeek: 0, onlyOwnLetters: false, position: {} }),
};

function logged(spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  return spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
}

describe("loadConnectors", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps the agent going when one connector's module fails while it is evaluated", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const broken: InstalledConnector = {
      declaration: connector("broken", () => ({})).declaration,
      folder: BARE_FOLDER,
      runtime: () => import("./test-support/throwing-runtime.js"),
    };
    const result = await loadConnectors([broken, FIXTURE_CONNECTOR]);
    expect(result.loaded.map(({ declaration }) => declaration.name)).toEqual(["fixture"]);
    expect(result.failed).toEqual([{ declaration: broken.declaration, reason: "load_error" }]);
    expect(logged(errors)).toEqual([expect.objectContaining({ code: "AGENT_CONNECTOR_LOAD_FAILED", connector: "broken", reason: "load_error" })]);
  });

  it("fails only the connector whose load() throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const result = await loadConnectors([
      connector("first", () => { throw new Error("settings missing"); }),
      connector("second", () => ({})),
    ]);
    expect(result.loaded.map(({ declaration }) => declaration.name)).toEqual(["second"]);
    expect(result.failed.map(({ declaration, reason }) => [declaration.name, reason])).toEqual([["first", "load_error"]]);
  });

  it("fails the later connector that takes a name another one already has", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const runtime = (): ConnectorRuntime => ({ tools: [{ ...tool, name: "shared_tool", zones: new Set(["owner"]) }] });
    const schedule = (): ConnectorRuntime => ({ schedules: [{ cron: "* * * * *", name: "poll", run: async () => undefined }] });
    const reminderCopy = (): ConnectorRuntime => ({ reminderCopy: async () => "shown" });
    const result = await loadConnectors([
      connector("first", runtime),
      connector("second", runtime),
      connector("third", schedule),
      connector("fourth", schedule),
      connector("first", () => ({})),
      connector("fifth", () => ({}), {}, SKILL_FOLDER),
      connector("sixth", () => ({}), {}, SKILL_FOLDER),
      connector("seventh", reminderCopy),
      connector("eighth", reminderCopy),
    ]);
    expect(result.loaded.map(({ declaration }) => declaration.name)).toEqual(["first", "third", "fifth", "seventh"]);
    expect(result.failed.map(({ declaration, reason }) => [declaration.name, reason])).toEqual([
      ["second", "name_conflict"], ["fourth", "name_conflict"], ["first", "name_conflict"], ["sixth", "name_conflict"],
      ["eighth", "name_conflict"],
    ]);
  });

  it("fails a runtime that does not match its declaration", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const route = { handle: async () => new Response(""), method: "GET", path: "/v1/a" } as const;
    const result = await loadConnectors([
      connector("unhandled", () => ({}), { routePaths: [{ method: "GET", path: "/v1/a" }] }),
      connector("undeclared", () => ({ routes: [route] })),
      connector("nocapture", () => ({}), { secretPatterns: [/secret/u] }),
      connector("noreads", () => ({ tools: [{ ...tool, child: "read", name: "reader", zones: new Set(["owner"]) }] })),
      connector("nozone", () => ({ tools: [{ ...tool, name: "nowhere", zones: new Set() }] })),
      connector("foreigncard", () => ({ approvalCards: { web_search: () => ({ actionLabel: "поиск", facts: [] }) } })),
      connector("maildeclared", () => ({ tools: [{ ...tool, name: "letters", zones: new Set(["owner"]) }] }), { mailCheckTool: "letters" }),
      connector("mailundeclared", () => ({ mailCheck })),
      connector("mailforeign", () => ({ mailCheck }), { mailCheckTool: "web_search" }),
      connector("undeclaredprocedure", () => ({}), {}, PROCEDURE_FOLDER),
      connector("missingprocedure", () => ({
        serviceSkills: [{ environments: new Set(["private"]), name: "procedure", tools: ["own"] }],
        tools: [{ ...tool, name: "own", zones: new Set(["owner"]) }],
      })),
    ]);
    expect(result.loaded).toEqual([]);
    expect(result.failed.map(({ reason }) => reason)).toEqual(Array(11).fill("invalid_runtime"));
  });

  it("writes one summary of what loaded and what failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await loadConnectors([FIXTURE_CONNECTOR, connector("down", () => { throw new Error("down"); })]);
    expect(logged(info)).toEqual([{
      code: "AGENT_CONNECTORS_LOADED",
      failed: [{ connector: "down", reason: "load_error" }],
      loaded: ["fixture"],
    }]);
  });
});
