/**
 * Stable application configuration.
 *
 * Exports:
 * - Agent compaction, per-turn model safety, session lifecycle, attachment, update, and timeout constants.
 * - Internal service locations and sandbox runner execution limits.
 * - Telegram group journal and proactive delivery model-context limits.
 * - Cross-process advisory-lock namespaces for sensitive workspace state.
 * - `requireRuntimeEnvironment`: reads required environment-specific values.
 */
import { z } from "zod";

// Half the model's window. Counted by the provider since 01.11.2026, a history now reaches it for real;
// past it every turn that misses the provider's cache reads the whole history again (about 14 s at 165 000
// tokens on qwen3.8-flash-next-ru, a minute and more on the earlier qwen3.8-27b).
export const AGENT_COMPACTION_THRESHOLD = 0.5;
// The model may perform substantial tool work, but one turn must never consume unbounded calls.
export const AGENT_MAX_MODEL_STEPS_PER_TURN = 100;
export const GROQ_TRANSCRIPTION_TIMEOUT_MS = 60_000;
export const SANDBOX_RUNNER_BASE_URL = "http://sandbox-runner:8080";
export const SESSION_INACTIVITY_DAYS = 30;
export const SESSION_GROUP_ROTATION_LOCK_HASH_SEED = 3;
export const FAMILY_SKILLS_LOCK_HASH_SEED = 4;
// A connector's locks: the key carries the connector's name, so two connectors never share one.
export const CONNECTOR_LOCK_HASH_SEED = 5;
export const SESSION_RETENTION_LEASE_MS = 15 * 60 * 1_000;
export const SESSION_RETENTION_DAYS = 1;
export const SESSION_TASK_ABANDONED_DAYS = 7;
export const SESSION_TASK_MAX_ACTIVE_PER_GROUP_TOPIC = 25;
export const SESSION_TASK_SWEEP_BATCH_SIZE = 100;
export const PROACTIVE_DELIVERY_CONTEXT_MAX_AGE_DAYS = 30;
export const PROACTIVE_DELIVERY_CONTEXT_MAX_CHARACTERS = 12_000;
export const PROACTIVE_DELIVERY_CONTEXT_MAX_ITEMS = 10;
export const PROACTIVE_DELIVERY_HISTORY_DEFAULT_LIMIT = 10;
export const PROACTIVE_DELIVERY_HISTORY_MAX_LIMIT = 50;
export const SOFTWARE_UPDATE_GITHUB_RESPONSE_MAX_BYTES = 1024 * 1024;
export const SOFTWARE_UPDATE_HTTP_TIMEOUT_MS = 15_000;
export const SOFTWARE_UPDATE_MANIFEST_MAX_BYTES = 64 * 1024;
// Мягко удалённый факт остаётся восстановимым это окно, затем вычищается физически вместе со
// связанными чанками и заявлениями по каскадам базовой таблицы.
export const MEMORY_SOFT_DELETE_RETENTION_DAYS = 30;
export const MEMORY_SOFT_DELETE_PURGE_BATCH_SIZE = 200;
export const TELEGRAM_API_REQUEST_TIMEOUT_MS = 15_000;
// A chat action is presentation only, yet a voice note waits for one in flight before it is sent.
export const TELEGRAM_CHAT_ACTION_TIMEOUT_MS = 3_000;
// A reaction is one tiny call that holds its chat's queue: three quick attempts, some twenty seconds at worst.
export const TELEGRAM_REACTION_ATTEMPT_TIMEOUT_MS = 5_000;
export const TELEGRAM_REACTION_REPEAT_PAUSES_MS: readonly number[] = [1_000, 3_000];
// A rate limit longer than this is not worth waiting out for an emoji.
export const TELEGRAM_REACTION_MAX_PAUSE_MS = 5_000;
// An open group's message whose connection broke goes once more after this pause: the breaks seen on
// 24.11–23.12.2026 were momentary.
export const TELEGRAM_OPEN_GROUP_REPEAT_PAUSE_MS = 2_000;
// A private chat shows the answer as Telegram's draft while the model writes it. Telegram allows 20
// draft and status calls in 5 s and 40 in 30 s per chat, and drops a draft after 30 s
// (core.telegram.org/api/bots/ai, «Live response streaming»; api/config `message_typing_draft_ttl`).
// On Android a visible draft blocks sending a message, so it shows only while text is written.
export const TELEGRAM_ANSWER_STREAMING_ENABLED = true;
export const TELEGRAM_DRAFT_MIN_INTERVAL_MS = 1_000;
export const TELEGRAM_DRAFT_KEEPALIVE_MS = 20_000;
// An unanswered approval parks its turn for as long as it takes. The confirmation window bounds
// that wait so one ignored prompt cannot freeze a chat.
export const TELEGRAM_HITL_APPROVAL_TIMEOUT_MS = 5 * 60 * 1_000;
// The lease outlasts a whole batch: a lease that expires mid-flight would let the next minute answer
// the same request twice.
export const TELEGRAM_HITL_TIMEOUT_LEASE_MS = 15 * 60 * 1_000;
export const TELEGRAM_HITL_TIMEOUT_SWEEP_BATCH_SIZE = 5;
export const TELEGRAM_GROUP_JOURNAL_CONTEXT_CHARACTERS = 12_000;
export const TELEGRAM_GROUP_JOURNAL_CONTEXT_MESSAGES = 100;
// Messages kept per chat, a group or a private one: about fourteen months of the busiest group
// (01.11.2026). History search reads them through the indexes of migration 144.
export const TELEGRAM_GROUP_JOURNAL_RETENTION_MESSAGES = 500_000;
export const TELEGRAM_ATTACHMENT_REFERENCE_LIST_DEFAULT_LIMIT = 50;
export const TELEGRAM_ATTACHMENT_REFERENCE_LIST_MAX_LIMIT = 50;
export const TELEGRAM_GROUP_TRUST_LOCK_HASH_SEED = 1;
export const TELEGRAM_INGRESS_LEASE_MS = 60 * 1_000;
export const TELEGRAM_INGRESS_ADMISSION_TIMEOUT_MS = 15 * 60 * 1_000;
// Bound expensive turns on the single-process deployment without letting groups occupy button slots.
export const TELEGRAM_INGRESS_MESSAGE_CONCURRENCY = 2;
export const TELEGRAM_INGRESS_CALLBACK_CONCURRENCY = 2;
// Private questions (/me, #467) run on their own slots, so a long group task never holds one back.
export const TELEGRAM_PRIVATE_QUESTION_CONCURRENCY = 2;
// Telegram accepts a reply to an ephemeral command only within 15 s of it; one second is kept for the call.
export const PRIVATE_QUESTION_REPLY_WINDOW_MS = 14_000;
// A private question and its answer are kept a day, then erased with the text of its raw copy (F8).
export const PRIVATE_QUESTION_RETENTION_MS = 24 * 60 * 60 * 1000;
// How many of the person's earlier private exchanges in the chat a new question sees.
export const PRIVATE_QUESTION_RECENT_EXCHANGES = 3;
// Wake-up turns run on their own slot, so a long wake-up never takes a message's place; at most
// this many wake-up turns run at once across all chats.
export const TELEGRAM_INGRESS_WAKEUP_CONCURRENCY = 1;
// A person often sends several messages in a row. A private chat's turn starts only after the chat
// has been quiet this long, so the whole burst is answered at once; a steady stream waits at most the cap.
export const TELEGRAM_PRIVATE_BURST_QUIET_MS = 2_000;
export const TELEGRAM_PRIVATE_BURST_MAX_WAIT_MS = 20_000;
// One burst is one model message: it stays well inside the turn's 12 000-character message budget.
export const TELEGRAM_PRIVATE_BURST_MAX_MESSAGES = 10;
export const TELEGRAM_PRIVATE_BURST_MAX_CHARACTERS = 6_000;
export const TELEGRAM_MAX_INBOUND_ATTACHMENT_BYTES = 20 * 1024 * 1024;
// A logical private message can be a Telegram media group (up to ten files).
export const TELEGRAM_MAX_ATTACHMENTS_PER_MESSAGE = 10;
export const TELEGRAM_MAX_OUTBOUND_DOCUMENT_BYTES = 50 * 1024 * 1024;
// Telegram refuses a whole rich-message upload over its request limit (a 45 MiB file passed, two
// 26 MiB files together did not), so the files of one answer share a margin below 50 MB.
export const TELEGRAM_RICH_MESSAGE_MEDIA_MAX_BYTES = 47 * 1024 * 1024;
export const TELEGRAM_RICH_MESSAGE_MEDIA_MAX_COUNT = 50;
// Telegram reads the uploaded files before it answers; a cut-off upload cannot be safely resent.
export const TELEGRAM_RICH_MEDIA_UPLOAD_TIMEOUT_MS = 180_000;
export const TELEGRAM_VOICE_MAX_BYTES = 20 * 1024 * 1024;
// One attempt to fetch a file from Telegram, a voice note or a photo or file of a message: its
// metadata, the download and the body together. A file of the 20 MB limit needs about 0.7 MB/s to
// arrive in time; real voice notes and photos are a few hundred KB. A stalled attempt is ended and
// repeated once, after a timeout or a dropped connection only (#498; photos since 16.11.2026, when
// Telegram held `getFile` for two minutes and then answered 504).
export const TELEGRAM_FILE_DOWNLOAD_ATTEMPT_TIMEOUT_MS = 30_000;
export const TELEGRAM_FILE_DOWNLOAD_ATTEMPTS = 2;
export const WORKSPACE_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const WORKSPACE_DELETION_LEASE_MS = 15 * 60 * 1_000;
export const WORKSPACE_TOOL_MAX_TEXT_BYTES = 1024 * 1024;
export const VISION_MAX_FILE_BYTES = 10_000_000;

const runtimeEnvironmentSchema = z
  .object({
    DATABASE_URL: z.string().min(1),
    GROQ_API_KEY: z.preprocess(
      (value) => value === "" ? undefined : value,
      z.string().min(1).optional(),
    ),
    INVITATION_SIGNING_SECRET: z.string().min(32),
    MODEL_API_KEY: z.string().regex(/^\S+$/u),
    TELEGRAM_BOT_TOKEN: z.string().min(1),
    TELEGRAM_BOT_USERNAME: z.string().min(1),
    TELEGRAM_WEBHOOK_SECRET_TOKEN: z.string().min(1),
  });

export function requireRuntimeEnvironment() {
  const parsed = runtimeEnvironmentSchema.safeParse(process.env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
    throw new Error(
      `AGENT_REQUIRED_CONFIG_MISSING: Отсутствуют обязательные настройки: ${fields}`,
    );
  }
  return parsed.data;
}
