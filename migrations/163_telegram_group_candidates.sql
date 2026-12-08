-- A group the bot was added to and that waits for the owner to connect it. A group that is not connected is
-- dropped whole (#465), so before this the agent had no way to learn a new group's id and title, and the owner
-- could not connect one. Telegram's own `my_chat_member` names the chat and who added the bot: only a member
-- of a family keeps a group waiting, in that family. The row stays after registration — the list leaves out a
-- connected group.
--
-- One row per chat keeps the time of the newest news of the bot there. When the bot leaves, or a stranger adds
-- it, the row keeps that time and nothing else, so older news delivered late cannot make the group wait again.
CREATE TABLE telegram_group_candidates (
  telegram_chat_id text PRIMARY KEY CHECK (telegram_chat_id ~ '^-[1-9][0-9]*$'),
  bot_membership_changed_at timestamptz NOT NULL,
  family_id uuid REFERENCES families(id) ON DELETE CASCADE,
  telegram_chat_type text CHECK (telegram_chat_type IN ('group', 'supergroup')),
  title text CHECK (char_length(title) BETWEEN 1 AND 255),
  added_by_user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT telegram_group_candidates_waiting_whole CHECK (
    (family_id IS NULL AND telegram_chat_type IS NULL AND title IS NULL AND added_by_user_id IS NULL)
    OR (family_id IS NOT NULL AND telegram_chat_type IS NOT NULL AND title IS NOT NULL AND added_by_user_id IS NOT NULL)
  )
);

CREATE INDEX telegram_group_candidates_family
  ON telegram_group_candidates (family_id, bot_membership_changed_at DESC)
  WHERE family_id IS NOT NULL;
