-- #589: a final answer whose Telegram send broke in the network may or may not have arrived. It is never
-- sent again on its own. The chat gets one message with a "send again" button, and only a person's press
-- sends the answer again. This table holds that offer: the answer as the turn produced it, where it went,
-- and how far the notice and the presses have got.
--
-- One offer per ambiguous delivery (`delivery_id` is unique), created in the same transaction that marks
-- the delivery ambiguous. Every press resends under its own outbox key, so a press replayed after a crash
-- finds its own attempt and sends nothing on its own. The rows live a day after the offer expires; nothing
-- here is created for deliveries that turned ambiguous before this release.
--
-- A press is decided once: on arrival, ahead of the chat queue, or by the queue when the arrival never
-- decided it. Its Telegram update is recorded in the transaction of that decision, whatever it was — a
-- resend, "already sending", "wait a second", expired — so the queue, reaching the same press minutes
-- later, never acts on a press the person was already answered about.

CREATE TABLE telegram_answer_resend_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id uuid NOT NULL UNIQUE REFERENCES telegram_final_deliveries(id) ON DELETE CASCADE,
  token text NOT NULL UNIQUE CHECK (token ~ '^[A-Za-z0-9_-]{22}$'),
  telegram_chat_id bigint NOT NULL,
  message_thread_id bigint CHECK (message_thread_id IS NULL OR message_thread_id > 0),
  format_version integer NOT NULL CHECK (format_version > 0),
  delivery_input json NOT NULL,
  status text NOT NULL DEFAULT 'notice_pending' CHECK (status IN (
    'notice_pending', 'notice_sending', 'offered', 'resending', 'resent', 'failed', 'expired', 'notice_failed'
  )),
  -- Telegram's rate limit asks to wait: the notice goes no earlier than this.
  notice_not_before timestamptz,
  notice_message_id bigint CHECK (notice_message_id IS NULL OR notice_message_id > 0),
  -- The press the current or last resend attempt belongs to; a replay of that press is already decided.
  current_update_id bigint CHECK (current_update_id IS NULL OR current_update_id >= 0),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_token uuid,
  lease_expires_at timestamptz,
  diagnostic_code text CHECK (diagnostic_code IS NULL OR diagnostic_code ~ '^AGENT_[A-Z0-9_]+$'),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT telegram_answer_resend_offers_lease_shape CHECK (
    (status IN ('notice_sending', 'resending')) = (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
  ),
  CONSTRAINT telegram_answer_resend_offers_notice_shape CHECK (
    status NOT IN ('offered', 'resending', 'resent') OR notice_message_id IS NOT NULL
  ),
  CONSTRAINT telegram_answer_resend_offers_press_shape CHECK (
    status <> 'resending' OR current_update_id IS NOT NULL
  )
);

CREATE INDEX telegram_answer_resend_offers_pending_idx
  ON telegram_answer_resend_offers (created_at) WHERE status = 'notice_pending';

CREATE TABLE telegram_answer_resend_presses (
  update_id bigint PRIMARY KEY CHECK (update_id >= 0),
  token text NOT NULL CHECK (char_length(token) > 0),
  decided_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX telegram_answer_resend_presses_decided_idx ON telegram_answer_resend_presses (decided_at);
