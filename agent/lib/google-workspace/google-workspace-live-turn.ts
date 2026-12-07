/**
 * Google Workspace changes happen only in a live turn with a person.
 *
 * Export:
 * - `googleWorkspaceChangeRefusal`: the refusal for a change in a delegated task or a scenario run,
 *   or null in a live turn.
 *
 * A Google change runs without the owner's button. A delegated child mostly reads untrusted pages,
 * and a scenario (an isolated run or a wake-up in the conversation) runs with nobody there to see it,
 * so text in a page or an email could otherwise send, forward or delete through them. Both keep
 * reads. The check reads the turn itself rather than reshaping the tool surface: a wake-up keeps the
 * conversation's tool descriptors byte-identical, so the provider keeps reusing its cache.
 *
 * Which turn is which is decided by `turnPresence`, the same rule every connector gets.
 */
import type { SessionContext } from "../../runtime/context.js";

import { AppError } from "../app-error.js";
import { turnPresence } from "../turn-presence.js";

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
