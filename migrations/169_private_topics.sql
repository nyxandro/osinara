-- Темы в личном чате (#644). Telegram включает темы сразу всему боту, поэтому у каждого личного чата здесь своя отметка:
-- в Telegram режим включён, пока он нужен хотя бы одному чату. Чат без строки тем никогда не просил.
CREATE TABLE private_topic_chats (
  telegram_chat_id text PRIMARY KEY CHECK (telegram_chat_id ~ '^[1-9][0-9]{0,19}$'),
  family_id uuid NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  enabled boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- brief — о чём тема и что уже решено: её разговор начинается с пустой истории. Удалённая тема остаётся строкой, чтобы
-- номер из старых записей истории было с чем сопоставить.
CREATE TABLE private_chat_topics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_chat_id text NOT NULL REFERENCES private_topic_chats(telegram_chat_id) ON DELETE CASCADE,
  message_thread_id bigint NOT NULL CHECK (message_thread_id > 0),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 128),
  brief text CHECK (char_length(brief) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (telegram_chat_id, message_thread_id)
);

-- Запреты темы без группы: с этой версии тема бывает и у личного чата. У напоминаний запрет остаётся намеренно, они
-- приходят в общий чат.
ALTER TABLE conversation_sessions DROP CONSTRAINT conversation_sessions_topic_requires_group;
ALTER TABLE telegram_group_messages DROP CONSTRAINT telegram_group_messages_transport_shape;
ALTER TABLE background_tasks DROP CONSTRAINT background_tasks_topic_requires_group;

ALTER TABLE agent_schedules
  ADD COLUMN home_topic_id uuid REFERENCES private_chat_topics(id) ON DELETE SET NULL,
  DROP CONSTRAINT agent_schedules_scope_shape,
  ADD CONSTRAINT agent_schedules_scope_shape CHECK (
    (scope = 'personal' AND owner_user_id IS NOT NULL AND group_id IS NULL
      AND message_thread_id IS NOT DISTINCT FROM forum_topic_id
      AND history_window_days IS NULL AND cardinality(tool_allowlist) = 0) OR
    (scope = 'family' AND owner_user_id IS NULL AND group_id IS NOT NULL
      AND history_window_days IS NULL AND cardinality(tool_allowlist) = 0) OR
    (scope = 'group' AND owner_user_id IS NULL AND group_id IS NOT NULL
      AND message_thread_id IS NULL AND forum_topic_id IS NULL)),
  -- Дом есть только у отдельного сценария: пробуждение живёт в разговоре и назад не переносится.
  ADD CONSTRAINT agent_schedules_home_topic_scenario CHECK (home_topic_id IS NULL OR (scope = 'personal' AND execution_context = 'isolated'));
CREATE INDEX agent_schedules_home_topic ON agent_schedules (home_topic_id) WHERE home_topic_id IS NOT NULL;

ALTER TABLE proactive_deliveries
  DROP CONSTRAINT proactive_deliveries_scope_shape,
  ADD CONSTRAINT proactive_deliveries_scope_shape CHECK (
    (scope = 'personal' AND owner_user_id IS NOT NULL AND group_id IS NULL) OR
    (scope IN ('family', 'group') AND owner_user_id IS NULL AND group_id IS NOT NULL
      AND (scope <> 'group' OR message_thread_id IS NULL)));

-- Кнопки ответа ждут в той теме, где показаны: сообщение из другой темы их не снимает.
ALTER TABLE telegram_reply_button_sets ADD COLUMN message_thread_id bigint CHECK (message_thread_id > 0);

-- Где попросили ключ: ожидание снимает обычное сообщение там же, а не в другой теме.
ALTER TABLE sandbox_api_keys ADD COLUMN intake_message_thread_id bigint CHECK (intake_message_thread_id > 0);
