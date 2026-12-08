/**
 * Connector locks on PostgreSQL.
 *
 * Constructs covered:
 * - A connector's lock on a key is exclusive: a second try answers busy while the first holds it.
 * - Two connectors locking the same key do not block each other.
 * - A failed transaction rolls back and releases the lock.
 */
import { afterAll, describe, expect, it } from "vitest";

import { closeDatabase } from "./database.js";
import { tryWithConnectorLock, withConnectorLock, withTransaction } from "./connector-transactions.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

describeWithDatabase("connector locks", () => {
  afterAll(async () => {
    await closeDatabase();
  });

  it("answers busy to a second holder of the same connector's key, and not to another connector", async () => {
    const results = await withConnectorLock("alpha", "workspace-1", async () => ({
      otherConnector: await tryWithConnectorLock("beta", "workspace-1", async () => "beta ran"),
      sameConnector: await tryWithConnectorLock("alpha", "workspace-1", async () => "alpha ran"),
    }));
    expect(results.sameConnector).toEqual({ busy: true });
    expect(results.otherConnector).toEqual({ busy: false, value: "beta ran" });
  });

  it("rolls back a failed transaction and frees the lock for the next holder", async () => {
    await expect(withConnectorLock("alpha", "workspace-2", async (tx) => {
      await tx.query("CREATE TABLE connector_lock_rollback_probe (value text)");
      throw new Error("planned failure");
    })).rejects.toThrow("planned failure");
    const exists = await withTransaction(async (tx) =>
      (await tx.query("SELECT to_regclass('connector_lock_rollback_probe') AS name")).rows[0].name);
    expect(exists).toBeNull();
    await expect(tryWithConnectorLock("alpha", "workspace-2", async () => "free")).resolves.toEqual({ busy: false, value: "free" });
  });
});
