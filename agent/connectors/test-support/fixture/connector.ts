/**
 * A test-only connector (#596) that uses every part of the contract, so the core's slots are checked
 * with a connector other than Google. It is never installed in production.
 *
 * Exports:
 * - `FIXTURE_DECLARATION`: its declaration.
 * - `FIXTURE_CONNECTOR`: its line for an installed list in tests.
 */
import { defineConnector, type InstalledConnector } from "../../host/contract.js";

export const FIXTURE_DECLARATION = defineConnector({
  infra: { environment: [], nginxLocations: [], programs: [], volumes: [] },
  name: "fixture",
  noticeKinds: [],
  routePaths: [{ method: "GET", path: "/v1/fixture/callback" }],
  secretPatterns: [/\bfixture-secret-[a-z0-9]{8}\b/u],
  tables: ["fixture_links"],
  title: "Тестовое подключение",
});

export const FIXTURE_CONNECTOR: InstalledConnector = {
  declaration: FIXTURE_DECLARATION,
  runtime: () => import("./runtime.js"),
};
