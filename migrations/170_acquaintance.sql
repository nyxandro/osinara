-- Знакомство с новым человеком (#660). Сколько оно длится, считается от users.created_at, поэтому заводить строки уже
-- подключённым людям не нужно. У давно знакомого человека строка с отметкой finished появляется при первом его сообщении:
-- дальше «новичок ли это» — поиск по ключу, а не подсчёт разговоров перед каждым шагом модели.
CREATE TABLE acquaintances (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  -- Ставится до отправки приветствия: сбой теряет одно сообщение, но не присылает второе.
  welcomed_at timestamptz,
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('declined', 'finished', 'returned')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT acquaintances_end_shape CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);

-- Журнал того, что агент спросил или предложил. Правило «тема один раз» держит код, а не ограничение: позже тему может
-- понадобиться повторить. about — слова агента, о чём именно речь: по ним понятно нажатие кнопки через несколько дней.
CREATE TABLE acquaintance_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES acquaintances(user_id) ON DELETE CASCADE,
  topic text NOT NULL CHECK (char_length(topic) BETWEEN 1 AND 40),
  about text NOT NULL CHECK (char_length(about) BETWEEN 1 AND 200),
  agent_turn_id text NOT NULL UNIQUE,
  call_id text NOT NULL,
  raised_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX acquaintance_steps_user ON acquaintance_steps (user_id, raised_at);

ALTER TYPE proactive_delivery_source_kind ADD VALUE 'welcome';
