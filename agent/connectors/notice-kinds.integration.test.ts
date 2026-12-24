/**
 * Every notice kind an installed connector declares is a value the database takes: without its migration the message
 * would reach the person and then fail to be recorded in the chat's history.
 */
import { afterAll, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../lib/database.js";
import { CONNECTOR_DECLARATIONS } from "./declarations.js";

const integrationTestsEnabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const integrationDatabaseUrl = process.env.DATABASE_URL;
if (integrationTestsEnabled && (!integrationDatabaseUrl || !new URL(integrationDatabaseUrl).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Integration-тесты разрешены только для БД с суффиксом _test");
}

(integrationTestsEnabled ? describe : describe.skip)("connector notice kinds in the database", () => {
  afterAll(async () => { await closeDatabase(); });

  it("stores each declared kind", async () => {
    const stored = (await database().query<{ kind: string }>(
      "SELECT unnest(enum_range(NULL::proactive_delivery_source_kind))::text AS kind",
    )).rows.map(({ kind }) => kind);
    expect(stored).toEqual(expect.arrayContaining(CONNECTOR_DECLARATIONS.flatMap(({ noticeKinds }) => [...noticeKinds])));
  });
});
