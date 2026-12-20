/**
 * Google Workspace changes happen in a turn of the person's own conversation.
 *
 * Exports:
 * - `googleWorkspaceChangeRefusal`: the refusal for a change in a delegated task or a scenario run, or null in a
 *   live turn and in a wake-up in the conversation.
 * - `googleWorkspaceConnectionChangeRefusal`: the same for connecting, disconnecting and restoring the account's
 *   calendar, which only a live turn may do.
 *
 * A Google change runs without the owner's button. A delegated child mostly reads untrusted pages, and an isolated
 * scenario or a background task's result runs with nobody there to see it, so text in a page or an email could
 * otherwise send, forward or delete through them: both keep reads. A wake-up in the conversation is the person's
 * own task going on without them, and the owner decided on 20.12.2026 that it acts without confirmations (#618).
 * Managing the account itself stays with the person. The check reads the turn itself rather than reshaping the tool
 * surface: a wake-up keeps the conversation's tool descriptors byte-identical, so the provider keeps reusing its cache.
 *
 * Which turn is which is decided by `turnPresence`, the same rule every connector gets.
 */
import { AppError, type SessionContext } from "../../host/tools.js";

import { turnPresence } from "../../host/caller.js";

export function googleWorkspaceChangeRefusal(ctx: Pick<SessionContext, "session">): AppError | null {
  const presence = turnPresence(ctx.session);
  if (presence === "delegated") {
    return new AppError(
      "AGENT_GOOGLE_WORKSPACE_SUBAGENT_WRITE_FORBIDDEN",
      "В делегированной задаче Google Workspace доступен только для чтения. Опишите нужное изменение в результате задачи: его выполнит основной агент",
      { isExpectedRefusal: true },
    );
  }
  if (presence === "scenario") {
    return new AppError(
      "AGENT_GOOGLE_WORKSPACE_SCENARIO_WRITE_FORBIDDEN",
      "В сценарии по расписанию Google Workspace доступен только для чтения. Сообщите в итоге, какое изменение нужно: человек попросит о нём в чате",
      { isExpectedRefusal: true },
    );
  }
  return null;
}

export function googleWorkspaceConnectionChangeRefusal(ctx: Pick<SessionContext, "session">): AppError | null {
  if (turnPresence(ctx.session) !== "wakeup") return googleWorkspaceChangeRefusal(ctx);
  return new AppError(
    "AGENT_GOOGLE_WORKSPACE_CONNECTION_NEEDS_PERSON",
    "Подключать и отключать Google можно только по просьбе человека в разговоре. Сообщите человеку, что нужно сделать",
    { isExpectedRefusal: true },
  );
}
