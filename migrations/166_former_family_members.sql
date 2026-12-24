-- People the owner removed from the family (#642). Their membership row is deleted, so nothing else would tell a removed
-- person from a stranger: the refusal they read, their messages in the family group and a guest link they open depend on
-- it. An approved invitation deletes the row again.
CREATE TABLE former_family_members (
  family_id uuid NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  removed_at timestamptz NOT NULL DEFAULT now(),
  removed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (family_id, user_id)
);

CREATE INDEX former_family_members_user ON former_family_members (user_id);
