-- A group the bot was added to and that waits for the owner to connect it. A group that is not connected is
-- dropped whole (#465), so before this the agent had no way to learn a new group's id and title, and the owner
-- could not connect one. Telegram's own `my_chat_member` names the chat and who added the bot: only a member
-- of a family keeps a group waiting, in that family. The row stays after registration — the list leaves out a
-- connected group — and goes when the bot leaves.
CREATE TABLE telegram_group_candidates (
  family_id uuid NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  telegram_chat_id text NOT NULL CHECK (telegram_chat_id ~ '^-[1-9][0-9]*$'),
  telegram_chat_type text NOT NULL CHECK (telegram_chat_type IN ('group', 'supergroup')),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 255),
  added_by_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_at timestamptz NOT NULL,
  PRIMARY KEY (telegram_chat_id, family_id)
);

CREATE INDEX telegram_group_candidates_family ON telegram_group_candidates (family_id, added_at DESC);
