/**
 * A connector's skills in the core's skill slots (#596).
 *
 * Constructs covered:
 * - A skill in a loaded connector's `skills/` folder is a built-in skill, read with the connector's preamble
 *   before its text.
 * - The owner's group status marks it as needing a connection an external group does not get, unless the
 *   connector allows its skills there.
 * - A connector's service skill comes into a turn exactly where one of its tools is, in its own zones.
 */
import { describe, expect, it, vi } from "vitest";

import type { ToolContext } from "../../runtime/tool.js";
import { FIXTURE_CONNECTOR } from "../../connectors/test-support/fixture/connector.js";

vi.mock("../../connectors/installed.js", () => ({ INSTALLED_CONNECTORS: [FIXTURE_CONNECTOR] }));
vi.mock("../group-connection/group-candidates.js", () => ({ groupCandidateRepository: { listWaiting: async () => [] } }));
vi.mock("../telegram-group-administration-repository.js", () => ({
  telegramGroupAdministrationRepository: { listStatuses: vi.fn().mockResolvedValue([]) },
}));
vi.mock("../family-skills/family-skill-repository.js", () => ({
  familySkillRepository: { grantableSkills: vi.fn().mockResolvedValue(new Map()) },
}));

const { GROUP_SAFE_SKILL_NAMES } = await import("./group-skill-catalog.js");
const { GROUP_SAFE_SKILL_DEFINITIONS } = await import("./group-skill-definitions.js");
const { serviceSkillsFor } = await import("../family-skills/service-skills.js");
const { default: manageTelegramGroup } = await import("../tools/manage_telegram_group.js");
const { FIXTURE_SKILL_PREAMBLE } = await import("../../connectors/test-support/fixture/runtime.js");

const OWNER_CONTEXT = {
  session: {
    auth: {
      current: {
        attributes: { familyId: "family-1", memoryScopes: ["personal", "family"], role: "owner", telegramChatId: "101", telegramChatType: "private" },
        authenticator: "telegram",
        principalId: "owner-1",
        principalType: "user",
      },
      initiator: null,
    },
    id: "session-1",
    turn: { id: "turn-1", sequence: 1 },
  },
} as unknown as ToolContext;

describe("connector skills", () => {
  it("are built-in skills read after the connector's preamble", () => {
    expect(GROUP_SAFE_SKILL_NAMES).toContain("fixture-skill");
    expect(GROUP_SAFE_SKILL_DEFINITIONS["fixture-skill"]!.markdown.startsWith(`${FIXTURE_SKILL_PREAMBLE}\n\n`)).toBe(true);
    expect(GROUP_SAFE_SKILL_DEFINITIONS.pdf!.markdown).not.toContain(FIXTURE_SKILL_PREAMBLE);
  });

  it("are marked as needing a connection an external group does not get", async () => {
    const status = await manageTelegramGroup.execute({ action: "status" }, OWNER_CONTEXT) as {
      skillRequirements: Record<string, Record<string, unknown>>;
    };

    expect(status.skillRequirements["fixture-skill"]).toEqual({ connectionRequired: true, externalConnectionAvailable: false, tools: [] });
    expect(status.skillRequirements.docx).not.toHaveProperty("connectionRequired");
  });

  it("bring a service skill only where its tool is, in its own zones", () => {
    expect(Object.keys(serviceSkillsFor("external", new Set(["fixture_linked"])))).toContain("fixture-procedure");
    expect(Object.keys(serviceSkillsFor("external", new Set(["web_search"])))).not.toContain("fixture-procedure");
    expect(Object.keys(serviceSkillsFor("private", new Set(["fixture_linked"])))).not.toContain("fixture-procedure");
  });
});
