/**
 * Everything the installation asks a person, in one conversation.
 *
 * Exports:
 * - `Answers` / `askAnswers`: the bot, the model, voice messages and the address, each proven to work.
 * - `confirmTakeover`: asks before the bot is taken away from another program or server.
 * - `findPublicIpv4`: this server's address on the internet; repeated while the person wants to.
 */
import { discoverPublicIpv4, normalizeSslipHostname } from "../address/public-ip.js";
import { runModelSetup, runVoiceSetup, type ModelSetupResult } from "../model-setup.js";
import { createTelegramTokenCheck, validateTelegramBot, type TelegramBot } from "../telegram.js";
import { readTelegramWebhook } from "../telegram-webhook.js";
import { askAddress, type AddressQuestion } from "./address-question.js";
import { cancelled, type InstallContext } from "./context.js";
import type { ChosenAddress } from "./release-files.js";
import { attemptStep } from "./retry.js";
import { explainReplacedToken } from "./steps.js";

export interface Answers {
  readonly address: ChosenAddress;
  readonly bot: TelegramBot;
  readonly groqApiKey: string | null;
  readonly model: ModelSetupResult;
}

export async function findPublicIpv4(context: InstallContext): Promise<string> {
  return await attemptStep(context, "public-address", "Узнаю адрес сервера в интернете", () =>
    discoverPublicIpv4(context.publicIpv4Sources));
}

/** Another program may live on this token; Telegram delivers a bot's messages to one place only. */
export async function confirmTakeover(
  context: InstallContext,
  bot: Pick<TelegramBot, "token" | "username">,
  { hostname, publicIpv4 }: { readonly hostname?: string; readonly publicIpv4: string },
): Promise<boolean> {
  const { url } = await attemptStep(context, "bot-webhook", "Проверяю, свободен ли бот", () =>
    readTelegramWebhook(bot.token, context.telegram).catch((error: unknown) => { throw explainReplacedToken(error); }));
  const host = URL.parse(url)?.host;
  // An earlier installation on this very server: there is nobody to take the bot from.
  if (url === "" || host === hostname || host === publicIpv4 || host === normalizeSslipHostname(publicIpv4)) return true;
  context.output.warning(
    `Бот @${bot.username} уже подключён к ${host ?? "другой программе"}. Если продолжить, сообщения пойдут сюда, а там он замолчит`,
  );
  return await context.prompts.confirm("Переключить этого бота на Osinara?", { defaultAnswer: false });
}

async function askBot(context: InstallContext, publicIpv4: string): Promise<TelegramBot> {
  const { getTelegramMe, output, prompts } = context;
  output.heading("Бот в Telegram");
  output.info("Откройте в Telegram @BotFather, отправьте ему /newbot и придумайте боту имя.");
  output.info("В ответ он пришлёт токен — строку вида 1234567890:AAE… Скопируйте её сюда.");
  for (;;) {
    const answer = await prompts.secret("Токен бота", { validate: createTelegramTokenCheck(getTelegramMe) });
    // The check lets an answer through when Telegram was silent; here it can be repeated without retyping.
    const bot = await attemptStep(context, "bot-token", "Проверяю бота", () => validateTelegramBot(answer, getTelegramMe));
    context.log.redact(bot.token);
    output.success(`Бот @${bot.username} найден`);
    if (await confirmTakeover(context, bot, { publicIpv4 })) return bot;
    output.info("Тогда создайте у @BotFather нового бота командой /newbot и вставьте его токен.");
  }
}

export async function askAnswers(context: InstallContext, question: AddressQuestion): Promise<Answers> {
  const { output, prompts } = context;
  for (;;) {
    const bot = await askBot(context, question.publicIpv4);
    const model = await runModelSetup(context);
    const groqApiKey = await runVoiceSetup({ ...context, purpose: "install" });
    output.heading("Адрес");
    const address = await askAddress(context, question);

    output.heading("Проверьте ответы");
    output.info(`Бот: @${bot.username}`);
    output.info(`Модель: ${model.model.displayName}`);
    output.info(`Голосовые: ${groqApiKey === null ? "без расшифровки" : "расшифровываются через Groq"}`);
    output.info(`Адрес: https://${address.hostname}`);
    const next = await prompts.select("Начинаем?", [
      { label: "Установить", value: "install" },
      { label: "Ответить на вопросы заново", value: "again" },
      { label: "Выйти, ничего не устанавливая", value: "exit" },
    ], { defaultValue: "install" });
    if (next === "exit") throw cancelled();
    if (next === "install") return { address, bot, groqApiKey, model };
  }
}

