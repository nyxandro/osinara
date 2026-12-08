/**
 * The service skill `bitrix24`.
 *
 * Constructs covered:
 * - The package passes the checks of any skill, with the limits of a family's own.
 * - It comes only where `manage_bitrix24` is, in the owner's private chat: never to a group, even a linked one.
 * - The daily archive's scenario it gives fits the limit of a scenario's text, with room for the group's details.
 */
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { AGENT_SCHEDULE_PROMPT_MAX_LENGTH } from "../../lib/agent-schedules/agent-schedule-config.js";
import { serviceSkillsFor } from "../../lib/family-skills/service-skills.js";
import { readSkillPackageFiles } from "../../lib/group-skills/group-skill-definitions.js";
import { FAMILY_SKILL_LIMITS, validateSkillPackage } from "../../runtime/skills/package-validation.js";

const ROOT = resolve(import.meta.dirname, "service-skills");
// What the owner's agent fills in: the date placeholders and a sentence or two of its own.
const SCENARIO_ROOM = 1_000;

describe("the bitrix24 service skill", () => {
  it("is a valid skill package", () => {
    const validated = validateSkillPackage({ expectedName: "bitrix24", files: readSkillPackageFiles(ROOT, "bitrix24"), limits: FAMILY_SKILL_LIMITS });

    expect(validated.description).toMatch(/^Load before/u);
  });

  it("comes only to the owner's private chat, with manage_bitrix24", () => {
    expect(serviceSkillsFor("private", new Set(["manage_bitrix24"]))).toHaveProperty("bitrix24");
    expect(serviceSkillsFor("private", new Set(["bitrix24_chat"]))).not.toHaveProperty("bitrix24");
    expect(serviceSkillsFor("family", new Set(["manage_bitrix24"]))).not.toHaveProperty("bitrix24");
    expect(serviceSkillsFor("external", new Set(["manage_bitrix24", "bitrix24_chat"]))).not.toHaveProperty("bitrix24");
  });

  it("gives a daily archive scenario that fits a scenario's text", () => {
    const skill = serviceSkillsFor("private", new Set(["manage_bitrix24"])).bitrix24!;
    const scenario = /```text\n([\s\S]+?)\n```/u.exec(skill.markdown)?.[1];

    expect(scenario).toContain("removeAfterSend");
    expect(scenario!.length + SCENARIO_ROOM).toBeLessThanOrEqual(AGENT_SCHEDULE_PROMPT_MAX_LENGTH);
  });
});
