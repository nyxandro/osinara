/**
 * The runtime of the test-only connector (#596).
 *
 * Export:
 * - `load`: a static tool per zone, a tool shown only to a linked group, a card, a route, a schedule,
 *   a capture and a service skill. Which group is linked is set by tests through `setFixtureLinkedGroup`.
 * - `setFixtureLinkedGroup`, `FIXTURE_CAPTURED`: test hooks.
 */
import { z } from "zod";

import { defineConnectorRuntime, type ConnectorCaller, type ConnectorRuntime } from "../../host/contract.js";
import { defineTool } from "../../host/tools.js";

let linkedGroup: string | null | Error = null;
export const FIXTURE_CAPTURED: string[] = [];

/** `null` — no group is linked; an `Error` — the live check fails. */
export function setFixtureLinkedGroup(value: string | null | Error): void {
  linkedGroup = value;
}

const READ_VIEW = {
  description: "Fixture tool, reading only.",
  inputSchema: z.object({ action: z.enum(["read"]) }).strict(),
};

const echo = (name: string) => defineTool({
  description: `Fixture tool ${name}.`,
  execute: async (input: { action: string }) => ({ action: input.action, tool: name }),
  inputSchema: z.object({ action: z.enum(["read", "write"]) }).strict(),
  replaySafe: true,
});

export function load(): ConnectorRuntime {
  return defineConnectorRuntime({
    approvalCards: {
      fixture_owner: (input) => ({ actionLabel: "тестовое действие", facts: [`Действие: ${String(input.action)}`] }),
    },
    capture: {
      async take(message) {
        FIXTURE_CAPTURED.push(message.text);
      },
    },
    dynamicTools: {
      names: ["fixture_linked"],
      async build(caller: ConnectorCaller) {
        if (linkedGroup instanceof Error) throw linkedGroup;
        if (caller.zone !== "external" || caller.groupId !== linkedGroup) return [];
        return [{ child: "read", definition: echo("fixture_linked"), name: "fixture_linked", privateQuestion: "read", readActions: ["read"], readView: READ_VIEW, scenario: true }];
      },
    },
    promptLines: {
      guest: "- Fixture service: `fixture_member`.",
      whereToGo: { family: "- Fixture service: `fixture_family`.", private: "- Fixture service: `fixture_member`." },
    },
    routes: [{ handle: async () => new Response("fixture"), method: "GET", path: "/v1/fixture/callback" }],
    schedules: [{ cron: "* * * * *", name: "fixture-poll", run: () => undefined }],
    serviceSkills: [{ environments: new Set(["external"]), name: "fixture-procedure", tools: ["fixture_linked"] }],
    tools: [
      { child: "none", definition: echo("fixture_owner"), name: "fixture_owner", privateQuestion: "none", scenario: false, zones: new Set(["owner"]) },
      { child: "read", definition: echo("fixture_member"), name: "fixture_member", privateQuestion: "none", readActions: ["read"], readView: READ_VIEW, scenario: true, zones: new Set(["member", "owner"]) },
      { child: "full", definition: echo("fixture_family"), name: "fixture_family", privateQuestion: "none", scenario: true, zones: new Set(["family_group"]) },
    ],
  });
}
