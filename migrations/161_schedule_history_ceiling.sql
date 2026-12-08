-- #597: a group automation's history window holds up to 10 000 messages, not 1000. The code raised its
-- ceiling (`SNAPSHOT_MAX_ENTRIES`, `TIMELINE_QUERY_LIMIT`); without this the snapshot of a busy day — the
-- live peak is 2278 messages — passes the code and fails on the table's own check. Only the bound changes:
-- every stored snapshot already fits the new one.
ALTER TABLE agent_schedule_history_snapshots
  DROP CONSTRAINT agent_schedule_history_snapshots_entry_count_check,
  ADD CONSTRAINT agent_schedule_history_snapshots_entry_count_check CHECK (entry_count BETWEEN 0 AND 10000);
