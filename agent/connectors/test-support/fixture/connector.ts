/**
 * A test-only connector (#596) that uses every part of the contract, so the core's slots are checked
 * with a connector other than Google. It is never installed in production.
 *
 * Exports:
 * - `FIXTURE_DECLARATION`, `FIXTURE_CONSEQUENCE`: its declaration and the closing sentence of its card.
 * - `FIXTURE_CONNECTOR`: its line for an installed list in tests.
 */
import { defineConnector, type InstalledConnector } from "../../host/contract.js";

export const FIXTURE_CONSEQUENCE = "Тестовое действие будет выполнено один раз.";

export const FIXTURE_DECLARATION = defineConnector({
  approvalConsequences: [FIXTURE_CONSEQUENCE],
  infra: { environment: [], nginxLocations: [], programs: [], volumes: [] },
  mailCheckTool: "fixture_member",
  name: "fixture",
  noticeKinds: ["fixture_notice"],
  promptLines: {
    external_group: "- Fixture service: `fixture_group`.",
    family_group: "- Fixture service: `fixture_family`.",
    guest: "- Fixture service for a guest: `fixture_member`.",
    member: "- Fixture service: `fixture_member`.",
    owner: "- Fixture service: `fixture_owner`, `fixture_member`.",
  },
  routePaths: [{ method: "GET", path: "/v1/fixture/callback" }],
  secretPatterns: [/\bfixture-secret-[a-z0-9]{8}\b/u],
  tables: ["fixture_links"],
  title: "Тестовое подключение",
});

export const FIXTURE_CONNECTOR: InstalledConnector = {
  declaration: FIXTURE_DECLARATION,
  folder: "agent/connectors/test-support/fixture",
  runtime: () => import("./runtime.js"),
};
