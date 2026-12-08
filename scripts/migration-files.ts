/**
 * The one list of database migrations: the core's and the connectors' (#596).
 *
 * Export:
 * - `migrationFiles`: `migrations/*.sql` and `agent/connectors/<name>/migrations/*.sql` under the project
 *   folder, in one order by file name, each with its absolute path.
 *
 * File names are the ledger's keys (`schema_migrations.name`), so they are unique across all folders: the
 * same name in two places stops with `AGENT_MIGRATION_NAME_DUPLICATE` before anything runs. A connector's
 * new migration takes the next common number, as the core's do. `host` and `test-support` are not
 * connectors. Both folders must exist: without them the working directory is not the project.
 * The runner script runs with Node's type stripping, so this file uses erasable syntax only.
 */
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

export interface MigrationFile {
  readonly name: string;
  /** The absolute path of the file. */
  readonly path: string;
}

const CONNECTORS_FOLDER = "agent/connectors";
const NOT_CONNECTORS = new Set(["host", "test-support"]);

function requireFolder(root: string, folder: string): string {
  const path = join(root, folder);
  // An empty list would let the runner report success having applied nothing.
  if (!existsSync(path)) throw new Error(`AGENT_MIGRATION_FOLDER_MISSING: ${path} does not exist; run from the project folder`);
  return path;
}

function sqlFiles(folder: string): MigrationFile[] {
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => ({ name: entry.name, path: join(folder, entry.name) }));
}

/** `root` is the project folder; the runner and the tests pass the working directory. */
export function migrationFiles(root: string): MigrationFile[] {
  const core = requireFolder(root, "migrations");
  const connectors = requireFolder(root, CONNECTORS_FOLDER);
  // A connector without migrations has no `migrations/` folder.
  const connectorFolders = readdirSync(connectors, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !NOT_CONNECTORS.has(entry.name))
    .map((entry) => join(connectors, entry.name, "migrations"))
    .filter((folder) => existsSync(folder));
  const files = [core, ...connectorFolders].flatMap(sqlFiles);
  const seen = new Map<string, string>();
  for (const file of files) {
    const earlier = seen.get(file.name);
    if (earlier !== undefined) {
      throw new Error(
        `AGENT_MIGRATION_NAME_DUPLICATE: "${file.name}" is in ${relative(root, earlier)} and ${relative(root, file.path)}; rename the newer one`,
      );
    }
    seen.set(file.name, file.path);
  }
  return files.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}
