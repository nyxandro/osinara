/**
 * The service skill `bitrix24`.
 *
 * Constructs covered:
 * - The package passes the checks of any skill, with the limits of a family's own.
 * - It comes only where `manage_bitrix24` is, in the owner's private chat: never to a group, even a linked one.
 */
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { serviceSkillsFor } from "../../lib/family-skills/service-skills.js";
import { readSkillPackageFiles } from "../../lib/group-skills/group-skill-definitions.js";
import { FAMILY_SKILL_LIMITS, validateSkillPackage } from "../../runtime/skills/package-validation.js";

const ROOT = resolve(import.meta.dirname, "service-skills");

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
});
