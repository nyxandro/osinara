-- #604: a proposal that never reached the owner no longer closes its version for good. Its row keeps its
-- terminal status (`delivery_failed`, `delivery_ambiguous`) and dead buttons — a decision needs `pending` —
-- while the next check offers the same version again with new buttons. One live proposal per version stays.
ALTER TABLE software_update_proposals DROP CONSTRAINT software_update_proposals_target_version_key;

CREATE UNIQUE INDEX software_update_proposals_live_version
  ON software_update_proposals (target_version)
  WHERE status NOT IN ('delivery_failed', 'delivery_ambiguous');
