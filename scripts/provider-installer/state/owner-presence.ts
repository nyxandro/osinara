/**
 * Whether the assistant already belongs to somebody.
 *
 * Exports:
 * - `OwnerPresence`: a definite answer or an honest "unknown" with the reason.
 * - `readOwnerPresence`: asks the running database; starts nothing and changes nothing.
 *
 * A caller that needs an answer while the database is down starts only `postgres` first.
 */
import type { HostCommandRunner } from "../contracts.js";
import { HostCommandError } from "../process-runner.js";
import {
  APPLICATION_PROJECT,
  listProjectContainers,
  runDocker,
  unexpectedAnswer,
  type ContainerFact,
} from "./docker-resources.js";

export type OwnerPresence =
  | { readonly kind: "absent" }
  | { readonly kind: "exists" }
  | { readonly cause: unknown; readonly kind: "unknown" };

// One migration creates both tables, so before it nobody could have been recorded.
const TABLES_EXIST_SQL = "SELECT to_regclass('public.users') IS NOT NULL";
const PEOPLE_EXIST_SQL =
  "SELECT EXISTS (SELECT 1 FROM public.users) OR EXISTS (SELECT 1 FROM public.family_memberships)";

async function askDatabase(run: HostCommandRunner, containerId: string, sql: string): Promise<boolean> {
  const answer = (await runDocker(run, [
    "exec", containerId, "psql", "-X", "-U", "osinara", "-d", "osinara", "-At", "-c", sql,
  ])).trim();
  if (answer !== "t" && answer !== "f") throw unexpectedAnswer(new Error(`unexpected psql answer: ${answer}`));
  return answer === "t";
}

export async function readOwnerPresence(
  run: HostCommandRunner,
  containers?: readonly ContainerFact[],
): Promise<OwnerPresence> {
  const postgres = (containers ?? await listProjectContainers(run, APPLICATION_PROJECT))
    .find(({ service, state }) => service === "postgres" && state === "running");
  if (postgres === undefined) {
    return { cause: new Error("the postgres container is not running"), kind: "unknown" };
  }
  try {
    if (!await askDatabase(run, postgres.id, TABLES_EXIST_SQL)) return { kind: "absent" };
    return { kind: await askDatabase(run, postgres.id, PEOPLE_EXIST_SQL) ? "exists" : "absent" };
  } catch (error) {
    // A database that is still starting or damaged proves nothing. A cancelled program is not an answer.
    if (error instanceof HostCommandError) return { cause: error, kind: "unknown" };
    throw error;
  }
}
