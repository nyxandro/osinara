/**
 * Who reads the rules about messages of a group: links, the place of an answer, mentions (#640, #652).
 *
 * Constructs covered:
 * - A live group turn reads all of them; a scenario reads links and how to call a participant; a
 *   private question links but calls nobody; a delegated child and a private chat read none.
 */
import { describe, expect, it } from "vitest";

import { modeInstructions } from "./mode-instructions.js";
import { GROUP_ANSWER_PLACE_RULES, GROUP_MESSAGE_LINK_RULES, SCHEDULED_GROUP_MENTION_RULES } from "./group-fragments.js";

const RULES = { links: GROUP_MESSAGE_LINK_RULES, mentions: SCHEDULED_GROUP_MENTION_RULES, place: GROUP_ANSWER_PLACE_RULES };
const rulesOf = (instructions: string) => Object.entries(RULES).filter(([, text]) => instructions.includes(text)).map(([name]) => name);

describe.each([
  ["family", { environment: "family" }],
  ["external", { capabilities: new Set(["list_group_history"]), environment: "external" }],
] as const)("rules about messages in a %s group", (_name, mode) => {
  it.each([
    ["a live turn", {}, ["links", "place"]],
    ["a scenario", { scheduledRun: true }, ["links", "mentions"]],
    ["a private question", { privateQuestion: true, scheduledRun: true }, ["links"]],
    ["a delegated child", { subagentTurn: true }, []],
  ])("gives %s only what it can use", (_turn, turn, expected) => {
    expect(rulesOf(modeInstructions({ ...mode, ...turn } as never))).toEqual(expected);
  });
});

it("says nothing about group messages in a private chat", () => {
  expect(rulesOf(modeInstructions({ environment: "private", owner: false }))).toEqual([]);
});
