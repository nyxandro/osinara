/**
 * Trusted Telegram delivery for Google Workspace OAuth links.
 *
 * Export:
 * - `deliverGoogleAuthorizationLink`: sends a state-bearing URL outside model context.
 */
import { deliverPrivateMessage } from "../../connectors/host/chats.js";
import { AppError } from "../../connectors/host/tools.js";
import { GOOGLE_OAUTH_STATE_TTL_MILLISECONDS } from "./google-workspace-config.js";

export async function deliverGoogleAuthorizationLink(
  chatId: string,
  authorizationUrl: string,
  expiresAt: Date,
): Promise<void> {
  try {
    await deliverPrivateMessage({
      chatId,
      text: [
        "Подключение Google Workspace:",
        authorizationUrl,
        `Ссылка действует до ${expiresAt.toISOString()}.`,
        "Откройте её в обычном браузере. Не пересылайте ссылку другим людям.",
      ].join("\n"),
    });
  } catch (error) {
    console.error(JSON.stringify({
      code: "AGENT_GOOGLE_OAUTH_TELEGRAM_DELIVERY_FAILED",
      errorName: error instanceof Error ? error.name : "UnknownError",
    }));
    // A fetch timeout is a DOMException with a read-only message, so the error is wrapped, not edited.
    throw new AppError(
      "AGENT_GOOGLE_OAUTH_TELEGRAM_DELIVERY_FAILED",
      "Telegram не подтвердил отправку ссылки для подключения Google. Проверьте личный чат; если ссылки нет, " +
        `повторите подключение через ${GOOGLE_OAUTH_STATE_TTL_MILLISECONDS / 60_000} минут, когда эта ссылка истечёт`,
      { cause: error },
    );
  }
}
