/**
 * The runtime of the test-only connector (#596).
 *
 * Export:
 * - `load`: a static tool per zone, a member's tool kept from scenarios, a tool shown only to a linked group, a card, a route, a schedule,
 *   a capture, a mail check, a reminder copy, a skill preamble and a service skill (its skills are in the folder). Which group
 *   is linked is set by tests through `setFixtureLinkedGroup`.
 * - `setFixtureLinkedGroup`, `setFixtureReminderCopy`, `setFixtureMailLook`, `FIXTURE_CAPTURED`, `FIXTURE_SKILL_PREAMBLE`: test hooks
 *   and the text put before its skills.
 */
import { z } from "zod";

import { defineConnectorRuntime, type ConnectorCaller, type ConnectorRuntime, type MailCheck } from "../../host/contract.js";
import { defineTool } from "../../host/tools.js";
import { FIXTURE_CONSEQUENCE } from "./connector.js";

let linkedGroup: string | null | Error = null;
let reminderCopy: string | Error = "fixture_will_show";
let fixtureMailLook: Awaited<ReturnType<MailCheck["look"]>> = { kind: "quiet", position: { fixture: 1 } };
export const FIXTURE_CAPTURED: string[] = [];
export const FIXTURE_SKILL_PREAMBLE = "Fixture preamble: every fixture tool answers in one line.";

/** `null` — no group is linked; an `Error` — the live check fails. */
export function setFixtureLinkedGroup(value: string | null | Error): void {
  linkedGroup = value;
}

/** What the fixture's mail check finds at every look. */
export function setFixtureMailLook(value: Awaited<ReturnType<MailCheck["look"]>>): void {
  fixtureMailLook = value;
}

/** What the reminder copy slot answers; an `Error` — it fails. */
export function setFixtureReminderCopy(value: string | Error): void {
  reminderCopy = value;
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
      fixture_owner: (input) => ({ actionLabel: "тестовое действие", consequence: FIXTURE_CONSEQUENCE, facts: [`Действие: ${String(input.action)}`] }),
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
    mailCheck: {
      look: async () => fixtureMailLook,
      refusal: () => null,
      start: async () => ({ kind: "ready", latest: ["id 1, from fixture"], matchesLastWeek: 1, onlyOwnLetters: false, position: { fixture: 1 } }),
    },
    async reminderCopy() {
      if (reminderCopy instanceof Error) throw reminderCopy;
      return reminderCopy;
    },
    routes: [{ handle: async () => new Response("fixture"), method: "GET", path: "/v1/fixture/callback" }],
    schedules: [{ cron: "* * * * *", name: "fixture-poll", run: async () => undefined }],
    skillPreamble: FIXTURE_SKILL_PREAMBLE,
    serviceSkills: [{ environments: new Set(["external"]), name: "fixture-procedure", tools: ["fixture_linked"] }],
    tools: [
      { child: "none", definition: echo("fixture_owner"), name: "fixture_owner", privateQuestion: "none", scenario: false, zones: new Set(["owner"]) },
      { child: "read", definition: echo("fixture_member"), name: "fixture_member", privateQuestion: "none", readActions: ["read"], readView: READ_VIEW, scenario: true, zones: new Set(["member", "owner"]) },
      { child: "full", definition: echo("fixture_family"), name: "fixture_family", privateQuestion: "none", scenario: true, zones: new Set(["family_group"]) },
      // Needs a person there; a delegated child of a live turn may still read with it.
      { child: "read", definition: echo("fixture_live"), name: "fixture_live", privateQuestion: "none", readActions: ["read"], readView: READ_VIEW, scenario: false, zones: new Set(["member"]) },
    ],
  });
}
