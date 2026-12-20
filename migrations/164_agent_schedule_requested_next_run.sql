-- The time of the next check a wake-up in the conversation set for itself while its run was still going (#618).
-- The run's completion re-plans the schedule, so a time written straight into next_run_at would be lost: the
-- completion takes this one instead of the rhythm's and clears it. Any other release of the schedule clears it too.
ALTER TABLE agent_schedules ADD COLUMN requested_next_run_at timestamptz;
