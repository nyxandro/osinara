/**
 * What stops Telegram from handing messages over to the bot, from its own report.
 *
 * Exports:
 * - `explainDeliveryError`: `last_error_message` of `getWebhookInfo` in words with the next action.
 *
 * Only Telegram sees the server from outside, so this report is the single proof that port 443 is open.
 * Error texts come from the Bot API server source (`WebhookActor.cpp`, tdlib/telegram-bot-api).
 */
import type { Explanation } from "./explanation.js";

const OPEN_PORT_HINT = "Откройте порт 443 для входящих соединений (TCP) в панели хостера: раздел «Файрвол», «Сетевые правила» или Security Group. Если сервер стоит дома, пробросьте порт 443 ещё и на роутере. Telegram повторит попытку сам";
const SHOW_LOGS_HINT = "Причину покажет журнал: osinara logs";

function explainResponse(status: number): Omit<Explanation, "cause"> {
  if (status === 401 || status === 403) {
    return {
      code: "OSINARA_TELEGRAM_DELIVERY_FORBIDDEN",
      hint: "Перезапустите Osinara командой osinara restart. Если не поможет, проверьте, не ставили ли бота с этим токеном на другой сервер",
      message: "Telegram доставляет сообщения на сервер, но Osinara их не принимает: секретное слово не совпадает",
    };
  }
  if (status >= 500) {
    return {
      code: "OSINARA_TELEGRAM_DELIVERY_NOT_READY",
      hint: SHOW_LOGS_HINT,
      message: `Telegram доходит до сервера, но Osinara не отвечает (код ответа ${status})`,
    };
  }
  return {
    code: "OSINARA_TELEGRAM_DELIVERY_OTHER_SERVER",
    hint: "Проверьте, что адрес бота ведёт на этот сервер и что прокси пересылает на Osinara все запросы без переадресации",
    message: `По адресу бота Telegram отвечает не Osinara (код ответа ${status})`,
  };
}

function explain(error: string): Omit<Explanation, "cause"> {
  const status = /^Wrong response from the webhook: (\d{3})/u.exec(error)?.[1];
  if (status !== undefined) return explainResponse(Number(status));
  if (/timed out|timeout expired/iu.test(error) && /read/iu.test(error)) {
    return {
      code: "OSINARA_TELEGRAM_DELIVERY_SLOW",
      hint: SHOW_LOGS_HINT,
      message: "Telegram доставил сообщение на сервер, но не дождался ответа от Osinara",
    };
  }
  if (/SSL|certificate/iu.test(error)) {
    return {
      code: "OSINARA_TELEGRAM_DELIVERY_CERTIFICATE",
      hint: "Если HTTPS обслуживает ваш собственный прокси, настройте на нём сертификат Let's Encrypt вместе с промежуточными. Иначе перезапустите Osinara: osinara restart",
      message: "Telegram не доверяет сертификату сервера и не отдаёт сообщения бота",
    };
  }
  if (/resolve|getaddrinfo|name or service not known/iu.test(error)) {
    return {
      code: "OSINARA_TELEGRAM_DELIVERY_DNS",
      hint: "Проверьте запись типа A в настройках DNS домена. Если меняли её недавно, подождите: Telegram повторит попытку сам",
      message: "Telegram не может узнать, на какой сервер ведёт имя бота",
    };
  }
  if (/refused/iu.test(error)) {
    return {
      code: "OSINARA_TELEGRAM_DELIVERY_PORT_CLOSED",
      hint: OPEN_PORT_HINT,
      message: "Telegram не может подключиться к серверу: соединения на порт 443 отклоняются",
    };
  }
  if (/timed out|timeout|unreachable|no route|can't connect|connection (?:closed|reset)/iu.test(error)) {
    return {
      code: "OSINARA_TELEGRAM_DELIVERY_PORT_CLOSED",
      hint: OPEN_PORT_HINT,
      message: "Telegram не может подключиться к серверу: порт 443, похоже, закрыт снаружи",
    };
  }
  return {
    code: "OSINARA_TELEGRAM_DELIVERY_FAILED",
    hint: OPEN_PORT_HINT,
    message: `Telegram не может доставить сообщения боту. Его ответ: «${error}»`,
  };
}

export function explainDeliveryError(error: string): Explanation {
  return { ...explain(error), cause: new Error(`Telegram delivery: ${error}`) };
}
