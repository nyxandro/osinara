/**
 * A connector's lines in the model's "Where to go" block (#596).
 *
 * Constructs covered:
 * - Each reader of a trusted chat (the owner, a family member, a guest, the family group) gets the line the
 *   connector declared for them, and no line declared for someone else.
 * - A connector that failed to load gets, in the same places, a line naming it as unavailable instead.
 * - A live turn of an external group gets the line declared for it; a scheduled run and a delegated child do not.
 */
import { describe, expect, it, vi } from "vitest";

import { defineConnector } from "../../connectors/host/contract.js";
import { FIXTURE_CONNECTOR } from "../../connectors/test-support/fixture/connector.js";

const BROKEN = vi.hoisted(() => ({ title: "Сломанное подключение" }));

vi.mock("../../connectors/installed.js", () => ({
  INSTALLED_CONNECTORS: [FIXTURE_CONNECTOR, {
    declaration: defineConnector({
      approvalConsequences: [],
      infra: { environment: [], nginxLocations: [], programs: [], volumes: [] },
      name: "broken",
      noticeKinds: [],
      promptLines: { owner: "- Broken service: `broken_tool`." },
      routePaths: [],
      secretPatterns: [],
      tables: [],
      title: BROKEN.title,
    }),
    folder: "agent/connectors/test-support",
    runtime: () => import("../../connectors/test-support/throwing-runtime.js"),
  }],
}));

const { trustedRouteRules } = await import("./trusted-fragments.js");
const { FIXTURE_DECLARATION } = await import("../../connectors/test-support/fixture/connector.js");
const { modeInstructions } = await import("./mode-instructions.js");

const OWNER = trustedRouteRules({ guest: false, openMatters: true, owner: true, scope: "personal" });
const MEMBER = trustedRouteRules({ guest: false, openMatters: true, owner: false, scope: "personal" });
const GUEST = trustedRouteRules({ guest: true, openMatters: true, owner: false, scope: "personal" });
const FAMILY = trustedRouteRules({ scope: "family" });

function external(options: { scheduledRun?: boolean; subagentTurn?: boolean } = {}): string {
  return modeInstructions({ capabilities: new Set(), environment: "external", ...options });
}

function linesOf(rules: string, title: string): string[] {
  return rules.split("\n").filter((line) => line.startsWith(`- ${title}:`));
}

describe("connector lines in Where to go", () => {
  it("gives each reader the line declared for them alone", () => {
    const lines = FIXTURE_DECLARATION.promptLines;
    const all = Object.values(lines);
    const readers = { family_group: FAMILY, guest: GUEST, member: MEMBER, owner: OWNER };

    for (const [reader, rules] of Object.entries(readers)) {
      const own = lines[reader as keyof typeof lines];
      expect(all.filter((line) => rules.includes(line))).toEqual([own]);
    }
  });

  it("names a failed connector as unavailable where its line would be", () => {
    const [unavailable] = linesOf(OWNER, BROKEN.title);

    expect(unavailable).toMatch(/unavailable/u);
    expect(OWNER).not.toContain("broken_tool");
    for (const rules of [MEMBER, GUEST, FAMILY]) expect(linesOf(rules, BROKEN.title)).toEqual([]);
  });

  it("gives a live turn of an external group its own line, and a run or a child none", () => {
    const line = FIXTURE_DECLARATION.promptLines.external_group!;

    expect(external()).toContain(line);
    expect(external({ scheduledRun: true })).not.toContain(line);
    expect(external({ subagentTurn: true })).not.toContain(line);
    for (const rules of [OWNER, MEMBER, GUEST, FAMILY]) expect(rules).not.toContain(line);
    expect(linesOf(external(), BROKEN.title)).toEqual([]);
  });
});
