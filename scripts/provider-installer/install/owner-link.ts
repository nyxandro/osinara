/**
 * The last screen: one link, and the proof that a real message reached this server.
 *
 * Exports:
 * - `connectOwner`: gives the link of the first owner and waits until it is used. The installation is
 *   complete before that, so leaving here loses nothing.
 */
import { explanationError } from "../address/explanation.js";
import { waitForOwner } from "../address/owner-wait.js";
import { buildOwnerBootstrapOutput } from "../configuration.js";
import { readTelegramWebhook } from "../telegram-webhook.js";
import type { InstallContext } from "./context.js";
import type { DockerStack } from "./docker-stack.js";
import { attemptStep } from "./retry.js";
import { readEnvironmentValue } from "./steps.js";

const NEW_LINK_COMMAND = "sudo osinara owner-bootstrap";

function sayGoodbye({ output }: InstallContext, botUsername: string): void {
  output.success(`Готово: вы — владелец бота @${botUsername}. Дальше просто пишите ему в Telegram`);
  output.info("Проверить сервер: sudo osinara doctor. Обновления бот предложит сам, в личных сообщениях.");
}

export async function connectOwner(context: InstallContext, stack: DockerStack): Promise<void> {
  const { log, now, output, progress, signal, sleep, telegram } = context;
  const botUsername = await readEnvironmentValue(context, "TELEGRAM_BOT_USERNAME");
  const token = await readEnvironmentValue(context, "TELEGRAM_BOT_TOKEN");
  if ((await stack.findOwner()).kind === "exists") {
    output.success(`Osinara работает, у бота @${botUsername} уже есть владелец`);
    return;
  }

  const code = await attemptStep(context, "owner-link", "Готовлю вашу ссылку", () => stack.createOwnerCode());
  log.redact(code.bootstrapCode);
  const { url } = buildOwnerBootstrapOutput({
    botUsername, code: code.bootstrapCode, expiresAt: code.bootstrapExpiresAt,
  });
  output.heading("Osinara установлена. Остался один шаг");
  output.info("Откройте эту ссылку и нажмите «Запустить» — так бот узнает, что вы его владелец:");
  output.info(url);
  output.info("Ссылка действует 15 минут. Никому её не пересылайте: владельцем станет тот, кто откроет её первым.");

  const outcome = await progress.step("Жду, когда вы откроете ссылку", async () => await waitForOwner({
    clock: now,
    expiresAt: new Date(code.bootstrapExpiresAt),
    hasOwner: async () => (await stack.findOwner()).kind === "exists",
    onStatus: (status) => {
      if (status.kind === "check-failed") {
        log.write("OWNER_WAIT_CHECK_FAILED", { error: status.error });
        return;
      }
      output.failure(explanationError(status));
    },
    readWebhook: () => readTelegramWebhook(token, telegram),
    signal,
    sleep,
  }));
  if (outcome === "connected") return sayGoodbye(context, botUsername);
  output.warning(outcome === "expired" ? "Срок ссылки истёк, её никто не открыл" : "Ожидание прервано, но Osinara уже установлена");
  output.info(`Получить новую ссылку: ${NEW_LINK_COMMAND}`);
}
