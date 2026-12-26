/**
 * Who reads the rules about messages of a group: links, the place of an answer, mentions (#640, #652).
 *
 * Constructs covered:
 * - A live group turn reads all of them; a scenario reads links and how to call a participant; a
 *   private question links but calls nobody; a delegated child and a private chat read none.
 */
import { describe, expect, it } from "vitest";

import { modeInstructions } from "./mode-instructions.js";

const RULES = {
  links: "## Pointing at an earlier message", mentions: "## Addressing a participant", place: "## Where your answer goes and whom it addresses",
};
const rulesOf = (instructions: string) => Object.entries(RULES).filter(([, heading]) => instructions.includes(heading)).map(([name]) => name);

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

it("does not send a group without the right to its history to a tool it does not have", () => {
  for (const turn of [{}, { scheduledRun: true }, { includeApplicationCore: false }]) {
    const instructions = modeInstructions({ capabilities: new Set(), environment: "external", ...turn } as never);
    expect(rulesOf(instructions)).toContain("links");
    expect(instructions).not.toContain("list_group_history");
  }
  expect(modeInstructions({ capabilities: new Set(), environment: "external", includeApplicationCore: false } as never)).not.toContain("sourceMessage");
});

it("says nothing about group messages in a private chat", () => {
  expect(rulesOf(modeInstructions({ environment: "private", owner: false }))).toEqual([]);
});
