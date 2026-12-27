/**
 * The upgrade of saved schedules to checks of their own (#638).
 *
 * Constructs covered:
 * - A monitor becomes a one-time schedule with a script check: its rhythm goes to the check, the end of its watch becomes the
 *   schedule's own day, and its limit, state and last look are kept.
 * - Other schedules keep their rhythm and get no check; the silence of separate scenarios is counted from their history.
 * - A look cut in the middle leaves no run behind.
 *
 * The statements run against tables of the former shape in a schema of their own, all of it rolled back.
 */
import { readFile } from "node:fs/promises";

import { afterAll, expect, describe, it } from "vitest";

import { closeDatabase, database } from "../database.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
if (enabled && !new URL(process.env.DATABASE_URL!).pathname.endsWith("_test")) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Нужна отдельная БД *_test");
}
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

(enabled ? describe : describe.skip)("schedule checks migration", () => {
  afterAll(closeDatabase);

  it("moves monitors to checks and counts the silence of scenarios so far", async () => {
    const migration = await readFile(new URL("../../../migrations/168_schedule_checks.sql", import.meta.url), "utf8");
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      await client.query("CREATE SCHEMA upgrade_test");
      await client.query("SET LOCAL search_path = upgrade_test, public");
      await client.query(`
        CREATE TABLE agent_schedules (
          id uuid PRIMARY KEY, execution_context text NOT NULL, status public.agent_schedule_status NOT NULL, timezone text NOT NULL,
          recurrence_kind text NOT NULL, recurrence_interval integer NOT NULL, recurrence_days_of_week smallint[],
          recurrence_anchor_at timestamptz NOT NULL, recurrence_anchor_local timestamp NOT NULL, occurrence_index integer NOT NULL,
          next_run_at timestamptz NOT NULL, max_runs integer, completed_runs integer NOT NULL,
          created_at timestamptz NOT NULL DEFAULT '2026-12-10T07:00Z',
          check_command text, check_until timestamptz, check_failures integer NOT NULL DEFAULT 0, check_unavailable integer NOT NULL DEFAULT 0,
          last_checked_at timestamptz, last_check_error_code text,
          CONSTRAINT agent_schedule_once_limit_valid CHECK (recurrence_kind <> 'once' OR max_runs IS NULL OR max_runs = 1),
          CONSTRAINT agent_schedule_check_shape CHECK (check_command IS NULL OR (check_until IS NOT NULL AND recurrence_kind <> 'once'))
        );
        CREATE TABLE agent_schedule_runs (
          id uuid PRIMARY KEY, schedule_id uuid NOT NULL REFERENCES agent_schedules(id), scheduled_for timestamptz NOT NULL, status text NOT NULL,
          check_trigger text CONSTRAINT agent_schedule_runs_check_trigger_check CHECK (check_trigger IN ('fired', 'failed', 'expired'))
        );
        CREATE TABLE proactive_deliveries (source_kind public.proactive_delivery_source_kind NOT NULL, source_id uuid NOT NULL);`);
      const schedule = async (values: Record<string, unknown>) => {
        const row = {
          completed_runs: 0, execution_context: "isolated", next_run_at: "2026-12-25T09:00Z", occurrence_index: 7, recurrence_anchor_at: "2026-12-01T09:00Z",
          recurrence_anchor_local: "2026-12-01T12:00", recurrence_interval: 1, recurrence_kind: "hourly", status: "active", timezone: "Europe/Moscow", ...values,
        };
        const columns = Object.keys(row);
        await client.query(`INSERT INTO agent_schedules (${columns.join(", ")}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(row));
      };
      await schedule({
        check_command: "echo готово", check_failures: 2, check_until: "2026-12-30T18:00Z", completed_runs: 1, execution_context: "conversation", id: id(1),
        last_checked_at: "2026-12-24T08:50Z", max_runs: 3, recurrence_interval: 30, recurrence_kind: "minutely", status: "paused",
      });
      await schedule({ id: id(2) });
      await schedule({ execution_context: "conversation", id: id(3), max_runs: 12, recurrence_kind: "daily" });
      await schedule({ id: id(4), recurrence_kind: "daily" });
      const runs: Array<[schedule: number, day: number, status: string, told: boolean]> = [
        [1, 1, "claimed", false],
        [2, 1, "completed", false], [2, 2, "completed", true], [2, 3, "completed", false], [2, 4, "failed", false], [2, 5, "completed", false],
        [3, 1, "completed", false],
        [4, 1, "completed", false], [4, 2, "completed", true],
      ];
      for (const [index, [scheduleId, day, status, told]] of runs.entries()) {
        const runId = `00000000-0000-4000-9000-0000000000${10 + index}`;
        await client.query("INSERT INTO agent_schedule_runs VALUES ($1, $2, $3, $4)", [runId, id(scheduleId), `2026-12-0${day}T09:00Z`, status]);
        if (told) await client.query("INSERT INTO proactive_deliveries VALUES ('agent_schedule', $1)", [runId]);
      }

      // The kind of the server's notice is the database's own and already there.
      await client.query(migration.slice(0, migration.indexOf("ALTER TYPE")));

      expect((await client.query("SELECT schedule_id, kind, condition, interval_minutes, next_check_at, last_checked_at, position, set_at, trouble FROM agent_schedule_checks")).rows)
        .toEqual([{
          condition: "echo готово", interval_minutes: 30, kind: "script", last_checked_at: new Date("2026-12-24T08:50Z"), next_check_at: new Date("2026-12-25T09:00Z"),
          position: null, schedule_id: id(1), set_at: new Date("2026-12-10T07:00Z"), trouble: null,
        }]);
      expect((await client.query(
        `SELECT id, recurrence_kind, recurrence_interval, next_run_at, recurrence_anchor_local::text AS anchor, occurrence_index, max_runs, completed_runs, status::text,
                silent_runs, silent_since FROM agent_schedules ORDER BY id`,
      )).rows).toMatchObject([
        { anchor: "2026-12-30 21:00:00", completed_runs: 1, id: id(1), max_runs: 3, next_run_at: new Date("2026-12-30T18:00Z"), occurrence_index: 0, recurrence_kind: "once", silent_runs: 0, status: "paused" },
        { id: id(2), next_run_at: new Date("2026-12-25T09:00Z"), occurrence_index: 7, recurrence_kind: "hourly", silent_runs: 2, silent_since: new Date("2026-12-03T09:00Z") },
        { id: id(3), recurrence_kind: "daily", silent_runs: 0, silent_since: null },
        { id: id(4), silent_runs: 0, silent_since: null },
      ]);
      expect((await client.query("SELECT 1 FROM agent_schedule_runs WHERE schedule_id = $1", [id(1)])).rowCount).toBe(0);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
