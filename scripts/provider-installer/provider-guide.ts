/**
 * What a person needs to know about each model provider: where the key is, whether money is needed,
 * and what to do when the provider refuses.
 *
 * Exports:
 * - `PROVIDER_CHOICES`: the provider question.
 * - `PROVIDER_GUIDES`, `ProviderGuide`: pages and payment rules.
 * - `GROQ_KEY_URL`: where the key for voice messages is created.
 * - `explainProviderError`: any failure of a provider call as an `InstallerError` with the next action.
 *
 * Addresses and conditions were read in the providers' documentation on 2026-12-24.
 */
import { isAppError } from "../../agent/lib/app-error.js";
import { PROVIDER_FAILURE_CODES, type FailureSource } from "../../agent/lib/provider-catalog/provider-failure.js";
import type { ModelProvider, PromptOption } from "./contracts.js";
import { InstallerError, isInstallerError } from "./errors.js";

export interface ProviderGuide {
  readonly keyUrl: string;
  /** Money, plans and their traps, in full sentences. */
  readonly payment: string;
  readonly paymentUrl: string;
}

export const PROVIDER_CHOICES: readonly PromptOption<ModelProvider>[] = [
  { label: "OpenRouter — сотни моделей разных компаний, оплата по расходу", value: "openrouter" },
  { label: "DeepSeek — модели самой DeepSeek, оплата по расходу", value: "deepseek" },
  { label: "NeuralDeep — российский сервис, оплата в рублях: тариф или кошелёк", value: "neuraldeep" },
  { label: "OpenCode Go — подписка от 10 долларов в месяц на набор моделей", value: "opencode-go" },
  { label: "MiniMax — модели самой MiniMax, оплата по расходу или подписка", value: "minimax" },
];

export const PROVIDER_GUIDES: Readonly<Record<ModelProvider, ProviderGuide>> = {
  deepseek: {
    keyUrl: "https://platform.deepseek.com/api_keys",
    payment: "Работает по предоплате: до первого запроса на счёте должны быть деньги.",
    paymentUrl: "https://platform.deepseek.com/top_up",
  },
  minimax: {
    keyUrl: "https://platform.minimax.io/console/keys",
    payment: "Нужны деньги на счёте или подписка M Plan. У подписки свой отдельный ключ: обычный с ней не работает.",
    paymentUrl: "https://platform.minimax.io/user-center/payment/balance",
  },
  neuraldeep: {
    keyUrl: "https://hub.neuraldeep.ru/app/keys",
    payment: "Нужен платный тариф или деньги в кошельке, бесплатного тарифа для Osinara мало. "
      + "Если платите из кошелька, переключите ключ в режим «Кошелёк» на странице ключей, иначе деньги не используются.",
    paymentUrl: "https://hub.neuraldeep.ru/app/billing",
  },
  "opencode-go": {
    keyUrl: "https://opencode.ai/console (меню аккаунта, раздел API keys)",
    payment: "Нужна подписка Go, от 10 долларов в месяц.",
    paymentUrl: "https://opencode.ai/console/go",
  },
  openrouter: {
    keyUrl: "https://openrouter.ai/settings/keys",
    payment: "Нужны деньги на счёте. Без пополнения отвечают только бесплатные модели, 50 запросов в день: "
      + "для постоянного помощника этого мало.",
    paymentUrl: "https://openrouter.ai/settings/credits",
  },
};

export const GROQ_KEY_URL = "https://console.groq.com/keys";

const WAIT_AND_RETRY = "Подождите пару минут и попробуйте ещё раз.";

/** Hints that hold for every provider; the exceptions are in `providerHint`. */
const COMMON_HINTS: Readonly<Record<string, string>> = {
  [PROVIDER_FAILURE_CODES["access-denied"]]:
    "Проверьте в личном кабинете, что ключу разрешена эта модель. Так же отвечают сервисы, которые не работают "
    + "в стране вашего сервера: тогда нужен другой поставщик.",
  [PROVIDER_FAILURE_CODES["answer-unreadable"]]: `${WAIT_AND_RETRY} Если повторится, выберите другого поставщика.`,
  [PROVIDER_FAILURE_CODES.busy]: `${WAIT_AND_RETRY} Если повторится, посмотрите лимиты в личном кабинете.`,
  [PROVIDER_FAILURE_CODES["model-not-found"]]: "Выберите другую модель.",
  [PROVIDER_FAILURE_CODES.network]:
    "Проверьте, что у сервера есть интернет, и попробуйте ещё раз. Если остальная сеть работает, доступ к этому "
    + "сервису с вашего сервера закрыт: выберите другого поставщика.",
  [PROVIDER_FAILURE_CODES["request-rejected"]]:
    "Выберите другую модель. Если отказ повторяется с любой моделью, выберите другого поставщика.",
  [PROVIDER_FAILURE_CODES.timeout]: "Попробуйте ещё раз. Если повторится, выберите другую модель или поставщика.",
  [PROVIDER_FAILURE_CODES.unavailable]: `${WAIT_AND_RETRY} Если не поможет, выберите другую модель или поставщика.`,
  AGENT_PROVIDER_CATALOG_FORMAT_CHANGED: `${WAIT_AND_RETRY} Если не поможет, выберите другого поставщика.`,
  AGENT_PROVIDER_CATALOG_NO_SUITABLE_MODELS:
    "Проверьте в личном кабинете, какие модели доступны этому ключу, или выберите другого поставщика.",
  AGENT_PROVIDER_CATALOG_RESPONSE_INVALID: `${WAIT_AND_RETRY} Если не поможет, выберите другого поставщика.`,
  AGENT_PROVIDER_METADATA_RESPONSE_INVALID: `${WAIT_AND_RETRY} Если не поможет, выберите другого поставщика.`,
  AGENT_PROVIDER_METADATA_UNAVAILABLE: `${WAIT_AND_RETRY} Если не поможет, выберите другого поставщика.`,
  AGENT_PROVIDER_SMOKE_ANSWER_INCOMPLETE: "Попробуйте ещё раз. Если повторится, выберите другую модель.",
  AGENT_PROVIDER_SMOKE_ANSWER_INVALID: "Попробуйте ещё раз. Если повторится, выберите другую модель.",
  AGENT_PROVIDER_SMOKE_TOOL_NOT_CALLED: "Попробуйте ещё раз. Если повторится, выберите другую модель.",
};

function providerHint(source: Exclude<FailureSource, "models-dev">, code: string): string | undefined {
  if (source === "groq") {
    if (code === PROVIDER_FAILURE_CODES["key-rejected"]) {
      return `Скопируйте ключ ещё раз целиком или создайте новый: ${GROQ_KEY_URL}`;
    }
    return "Попробуйте ещё раз или продолжайте без голосовых сообщений: их можно подключить позже командой sudo osinara config.";
  }
  const { keyUrl, paymentUrl } = PROVIDER_GUIDES[source];
  if (code === PROVIDER_FAILURE_CODES["key-rejected"]) {
    return `Скопируйте ключ ещё раз целиком или создайте новый: ${keyUrl}`;
  }
  if (code === PROVIDER_FAILURE_CODES["no-money"]) {
    return `Пополните счёт и попробуйте ещё раз: ${paymentUrl}. Или выберите модель дешевле.`;
  }
  if (code === PROVIDER_FAILURE_CODES["access-denied"]) {
    if (source === "opencode-go") {
      return `Проверьте, что подписка Go оплачена: ${paymentUrl}. Если она есть, откройте в консоли OpenCode `
        + "Settings › Privacy и разрешите регион Global: без него часть моделей не отвечает.";
    }
    if (source === "neuraldeep") {
      return `Модель не входит в тариф этого ключа. Смените тариф: ${paymentUrl}. Если кошелёк уже пополнен, `
        + `переключите ключ в режим «Кошелёк»: ${keyUrl}`;
    }
  }
  if (source === "openrouter" && code === PROVIDER_FAILURE_CODES["model-not-found"]) {
    return "Выберите другую модель. Бесплатные модели ещё могут быть запрещены настройками приватности: "
      + "https://openrouter.ai/settings/privacy";
  }
  return COMMON_HINTS[code];
}

/** Application errors keep their code and words; a raw one gets the caller's, with itself as the cause. */
export function explainProviderError(
  error: unknown,
  source: Exclude<FailureSource, "models-dev">,
  unexpected: { readonly code: string; readonly message: string },
): InstallerError {
  if (isInstallerError(error)) return error;
  if (isAppError(error)) {
    return new InstallerError(error.code, error.message.slice(error.code.length + 2), {
      cause: error,
      hint: providerHint(source, error.code),
    });
  }
  return new InstallerError(unexpected.code, unexpected.message, { cause: error });
}
