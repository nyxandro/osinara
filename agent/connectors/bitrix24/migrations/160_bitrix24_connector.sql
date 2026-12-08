-- Подключение Битрикс24 (#597): портал семьи с ботом Осинары, чаты, куда люди добавили бота, и связи
-- «внешняя группа Telegram → чат Битрикса» с правами писать и читать.
--
-- Вебхук и токен бота хранятся только запечатанными (`sealConnectorSecret`, привязка к имени
-- подключения): объект {authTag, ciphertext, nonce}. Тексты сообщений Битрикса не хранятся.
-- Связка сверяется внешними ключами: группа чужой семьи и чат чужого подключения в неё не попадут.
CREATE TABLE bitrix24_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL UNIQUE REFERENCES families(id) ON DELETE CASCADE,
  portal_host text NOT NULL CHECK (char_length(portal_host) BETWEEN 1 AND 253),
  webhook_user_id bigint NOT NULL CHECK (webhook_user_id > 0),
  webhook_token jsonb NOT NULL CHECK (webhook_token ?& ARRAY['authTag', 'ciphertext', 'nonce']),
  -- Сообщение лички, которым пришёл вебхук («чат:номер»): повтор доставки того же сообщения ничего не меняет.
  webhook_message text NOT NULL CHECK (webhook_message ~ '^-?[0-9]+:[0-9]+$'),
  -- Код и токен бота постоянны: повтор регистрации с ними возвращает того же бота.
  bot_code text NOT NULL CHECK (bot_code ~ '^[a-z0-9_]{1,50}$'),
  bot_token jsonb NOT NULL CHECK (bot_token ?& ARRAY['authTag', 'ciphertext', 'nonce']),
  bot_id bigint CHECK (bot_id > 0),
  -- Читать чаты может только `supervisor`, а тип бота потом не сменить.
  bot_type text NOT NULL CHECK (bot_type IN ('supervisor')),
  -- Номер, с которого Битрикс отдаёт следующие события; подтверждённые он удаляет.
  event_offset bigint NOT NULL DEFAULT 0 CHECK (event_offset >= 0),
  status text NOT NULL CHECK (status IN ('registering', 'active', 'rejected')),
  last_poll_at timestamptz,
  last_poll_error_code text CHECK (char_length(last_poll_error_code) BETWEEN 1 AND 100),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, family_id),
  CHECK (status <> 'active' OR bot_id IS NOT NULL)
);

-- Чат Битрикса, куда добавлен бот. У бота нет метода «мои чаты»: строка появляется из события
-- добавления бота или по номеру `chatNNN`, который назвал владелец.
CREATE TABLE bitrix24_chats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL REFERENCES bitrix24_connections(id) ON DELETE CASCADE,
  dialog_id text NOT NULL CHECK (dialog_id ~ '^chat[1-9][0-9]*$'),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 1000),
  last_message_id bigint NOT NULL DEFAULT 0 CHECK (last_message_id >= 0),
  joined_at timestamptz NOT NULL DEFAULT now(),
  -- Битрикс не сообщает, что бота удалили: отметку ставит отказ «бот не участник».
  bot_missing_since timestamptz,
  UNIQUE (connection_id, dialog_id),
  UNIQUE (id, connection_id)
);

-- У группы не больше одной связи: новая заменяет прежнюю.
CREATE TABLE bitrix24_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  family_id uuid NOT NULL,
  group_id uuid NOT NULL UNIQUE,
  chat_id uuid NOT NULL,
  can_read boolean NOT NULL,
  can_write boolean NOT NULL,
  last_write_at timestamptz,
  last_write_error_code text CHECK (char_length(last_write_error_code) BETWEEN 1 AND 100),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (connection_id, family_id) REFERENCES bitrix24_connections(id, family_id) ON DELETE CASCADE,
  FOREIGN KEY (group_id, family_id) REFERENCES telegram_groups(id, family_id) ON DELETE CASCADE,
  FOREIGN KEY (chat_id, connection_id) REFERENCES bitrix24_chats(id, connection_id) ON DELETE CASCADE
);

CREATE INDEX bitrix24_links_connection_idx ON bitrix24_links (connection_id, family_id);
CREATE INDEX bitrix24_links_chat_idx ON bitrix24_links (chat_id, connection_id);

-- Служебное сообщение подключения видно модели в истории, как доставленные напоминания.
ALTER TYPE proactive_delivery_source_kind ADD VALUE 'bitrix24_connection';
