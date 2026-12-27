-- A scenario's run ended because the owner closed its author's access (#642) is written as failed, for it brought nothing.
-- It is no failure to alert about: the owner decided it a moment ago. The alert OsinaraScheduleRunFailedRecently reads this
-- view and would otherwise burn for an hour. A run that lost its chat (AGENT_SCHEDULE_DESTINATION_REVOKED) still counts.
-- Columns and grants stay as they are, so the collector needs no change.
CREATE OR REPLACE VIEW monitoring_agent_schedule_runs AS
  SELECT status::text AS status,
         count(*) FILTER (WHERE created_at > now() - interval '24 hours') AS total,
         count(*) FILTER (WHERE updated_at > now() - interval '1 hour') AS recent
  FROM agent_schedule_runs
  WHERE (created_at > now() - interval '24 hours' OR updated_at > now() - interval '1 hour')
    AND error_code IS DISTINCT FROM 'AGENT_SCHEDULE_ACCESS_REVOKED'
  GROUP BY status;
