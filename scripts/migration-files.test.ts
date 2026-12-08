/**
 * One list of migrations for the core and the connectors (#596).
 *
 * Constructs covered:
 * - Core and connector migrations run in one order by file name; `host`, `test-support` and files other
 *   than `.sql` are not migrations.
 * - The same file name in two places stops with `AGENT_MIGRATION_NAME_DUPLICATE`, and the runner stops
 *   before it reaches the database.
 * - A working directory without `migrations/` or `agent/connectors/` is refused, not read as no migrations.
 * - The repository's own migrations have no repeated name.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { migrationFiles } from "./migration-files.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

async function projectWith(files: readonly string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "osinara-migrations-"));
  roots.push(root);
  for (const file of files) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), "SELECT 1;");
  }
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("migration files", () => {
  it("orders core and connector migrations together by name", async () => {
    const root = await projectWith([
      "migrations/011_core_after.sql",
      "migrations/009_core_before.sql",
      "migrations/README.md",
      "agent/connectors/alpha/migrations/010_alpha_tables.sql",
      "agent/connectors/beta/connector.ts",
      "agent/connectors/host/migrations/012_not_a_connector.sql",
      "agent/connectors/test-support/migrations/013_not_a_connector.sql",
      "agent/connectors/installed.ts",
    ]);

    expect(migrationFiles(root)).toEqual([
      { name: "009_core_before.sql", path: join(root, "migrations/009_core_before.sql") },
      { name: "010_alpha_tables.sql", path: join(root, "agent/connectors/alpha/migrations/010_alpha_tables.sql") },
      { name: "011_core_after.sql", path: join(root, "migrations/011_core_after.sql") },
    ]);
  });

  it.each([
    ["the core and a connector", ["migrations/010_tables.sql", "agent/connectors/alpha/migrations/010_tables.sql"]],
    ["two connectors", ["agent/connectors/alpha/migrations/010_tables.sql", "agent/connectors/beta/migrations/010_tables.sql"]],
  ])("refuses one name in %s", async (_case, files) => {
    const root = await projectWith(["migrations/009_core.sql", ...files]);

    expect(() => migrationFiles(root)).toThrow(/^AGENT_MIGRATION_NAME_DUPLICATE: .*010_tables\.sql/u);
  });

  it("stops the runner before it reaches the database", async () => {
    const root = await projectWith(["migrations/010_tables.sql", "agent/connectors/alpha/migrations/010_tables.sql"]);

    // Nothing listens on port 9: a runner that connected first would fail with a connection error instead.
    const run = execFileAsync(process.execPath, ["--experimental-strip-types", resolve("scripts/migrate.ts")], {
      cwd: root,
      env: { ...process.env, DATABASE_URL: "postgres://nobody@127.0.0.1:9/none" },
    });

    await expect(run).rejects.toMatchObject({ stderr: expect.stringContaining("AGENT_MIGRATION_NAME_DUPLICATE") });
  });

  it.each(["migrations", "agent/connectors"])("refuses a project without %s", async (folder) => {
    const root = await projectWith(["migrations/009_core.sql", "agent/connectors/installed.ts"]);
    await rm(join(root, folder), { force: true, recursive: true });

    expect(() => migrationFiles(root)).toThrow(/^AGENT_MIGRATION_FOLDER_MISSING: /u);
  });

  it("finds no repeated name among the repository's migrations", () => {
    const names = migrationFiles(process.cwd()).map(({ name }) => name);

    expect(names[0]).toBe("001_initial.sql");
    expect(new Set(names).size).toBe(names.length);
  });
});
