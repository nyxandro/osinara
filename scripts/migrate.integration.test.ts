/**
 * The real migration runner applies core and connector migrations in one order (#596).
 *
 * Construct covered:
 * - `scripts/migrate.ts` applies `009` of the core, `010` of a connector and `011` of the core in that
 *   order, each once, and records all three in the ledger. Runs against an isolated schema of the test
 *   database.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { afterAll, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../agent/lib/database.js";

const describeWithDatabase = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" ? describe : describe.skip;
const TEST_SCHEMA = "test_migration_runner_order";
const execFileAsync = promisify(execFile);

function schemaDatabaseUrl(): string {
  const value = process.env.DATABASE_URL;
  if (!value || !new URL(value).pathname.endsWith("_test")) {
    throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-теста миграций нужна отдельная БД *_test");
  }
  // PostgreSQL applies this only to the runner's connection, keeping its tables out of public.
  const url = new URL(value);
  url.searchParams.set("options", `-c search_path=${TEST_SCHEMA},public`);
  return url.toString();
}

async function projectWith(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "osinara-migrate-"));
  for (const [file, sql] of Object.entries(files)) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), sql);
  }
  return root;
}

describeWithDatabase("migration runner", () => {
  afterAll(closeDatabase);

  it("applies core and connector migrations in one order by name", async () => {
    const root = await projectWith({
      "agent/connectors/alpha/migrations/010_alpha_tables.sql": "INSERT INTO migration_order (name) VALUES ('010');",
      "migrations/009_core_before.sql":
        "CREATE TABLE migration_order (position serial PRIMARY KEY, name text NOT NULL); INSERT INTO migration_order (name) VALUES ('009');",
      "migrations/011_core_after.sql": "INSERT INTO migration_order (name) VALUES ('011');",
    });
    const client = await database().connect();
    try {
      await client.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
      await client.query(`CREATE SCHEMA ${TEST_SCHEMA}`);

      await execFileAsync(process.execPath, ["--experimental-strip-types", resolve("scripts/migrate.ts")], {
        cwd: root,
        env: { ...process.env, DATABASE_URL: schemaDatabaseUrl() },
      });

      const order = await client.query<{ name: string }>(`SELECT name FROM ${TEST_SCHEMA}.migration_order ORDER BY position`);
      expect(order.rows.map(({ name }) => name)).toEqual(["009", "010", "011"]);
      const ledger = await client.query<{ name: string }>(`SELECT name FROM ${TEST_SCHEMA}.schema_migrations ORDER BY name`);
      expect(ledger.rows.map(({ name }) => name)).toEqual(["009_core_before.sql", "010_alpha_tables.sql", "011_core_after.sql"]);
    } finally {
      try {
        await client.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
      } finally {
        client.release();
        await rm(root, { force: true, recursive: true });
      }
    }
  });
});
