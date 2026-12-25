/**
 * The model and voice part of the conversation with a person, shared by `install` and `config`.
 *
 * Exports:
 * - `runModelSetup`: provider, key, model and reasoning that are proven to work together.
 * - `runVoiceSetup`: Groq key for voice messages, or null when it was skipped.
 * - Their dependency and result types.
 *
 * Key constructs:
 * - `NextAction`: what a person chooses after a failure. Nothing here ends the program: each failure is
 *   shown with its reason, then the same step is repeated or an earlier answer is changed.
 */
import { PROVIDER_FAILURE_CODES, PROVIDER_NAMES } from "../../agent/lib/provider-catalog/provider-failure.js";
import type { ProviderKeyStanding } from "../../agent/lib/provider-catalog/provider-key-check.js";
import type {
  InstallerOutput,
  InstallLog,
  ListModels,
  ModelProvider,
  NormalizedModel,
  ProgressReporter,
  PromptAdapter,
  ReasoningSelection,
  ReasoningSelectionMarker,
  ValidateGroq,
  ValidateModel,
} from "./contracts.js";
import { isCancellation, isInstallerError } from "./errors.js";
import { askCheckedKey, examineKey, isKeyRejection, type KeyVerdict } from "./key-question.js";
import { chooseModel } from "./model-choice.js";
import type { CheckProviderKey } from "./provider-adapters.js";
import { GROQ_KEY_URL, PROVIDER_CHOICES, PROVIDER_GUIDES } from "./provider-guide.js";
import { chooseReasoning } from "./reasoning-selection.js";

interface ConversationDependencies {
  readonly log: InstallLog;
  readonly output: InstallerOutput;
  readonly progress: ProgressReporter;
  readonly prompts: PromptAdapter;
}

export interface ModelSetupDependencies extends ConversationDependencies {
  readonly checkKey: CheckProviderKey;
  readonly listModels: ListModels;
  readonly validateModel: ValidateModel;
}

export interface ModelSetupResult {
  readonly apiKey: string;
  readonly model: NormalizedModel;
  readonly provider: ModelProvider;
  readonly reasoning: ReasoningSelection | null;
  readonly reasoningSelection: ReasoningSelectionMarker;
}

export interface VoiceSetupDependencies extends ConversationDependencies {
  /** `reconfigure`: skipping the key removes the one the server already has. */
  readonly purpose: "install" | "reconfigure";
  readonly validateGroq: ValidateGroq;
}

type NextAction = "continue" | "key" | "model" | "provider" | "retry";

const ACTION_LABELS: Readonly<Record<NextAction, string>> = {
  continue: "Продолжить как есть",
  key: "Ввести другой ключ",
  model: "Выбрать другую модель",
  provider: "Выбрать другого поставщика",
  retry: "Попробовать ещё раз",
};

/** What usually helps against a failure; every other one is worth repeating first. */
const HELPFUL_ACTIONS: Readonly<Record<string, NextAction>> = {
  [PROVIDER_FAILURE_CODES["access-denied"]]: "model",
  [PROVIDER_FAILURE_CODES["key-rejected"]]: "key",
  [PROVIDER_FAILURE_CODES["model-not-found"]]: "model",
  [PROVIDER_FAILURE_CODES["request-rejected"]]: "model",
  AGENT_PROVIDER_CATALOG_NO_SUITABLE_MODELS: "provider",
};

/** The first action is suggested unless the failure has a better remedy among them. */
async function askNextAction<T extends NextAction>(
  prompts: PromptAdapter,
  actions: readonly T[],
  error?: unknown,
): Promise<T> {
  const helpful = isInstallerError(error) ? HELPFUL_ACTIONS[error.code] : undefined;
  return await prompts.select(
    "Что делаем дальше?",
    actions.map((value) => ({ label: ACTION_LABELS[value], value })),
    { defaultValue: actions.find((action) => action === helpful) ?? actions[0]! },
  );
}

function describeStanding(provider: ModelProvider, standing: Exclude<ProviderKeyStanding, { kind: "accepted" }>): string {
  const name = PROVIDER_NAMES[provider];
  const { keyUrl, paymentUrl } = PROVIDER_GUIDES[provider];
  if (standing.kind === "no-money") {
    return `${name} принял ключ, но на счёте нет денег: модель не ответит. Пополнить: ${paymentUrl}`;
  }
  if (standing.kind === "never-paid") {
    return `${name} принял ключ, но счёт ещё ни разу не пополняли: ответят только бесплатные модели. Пополнить: ${paymentUrl}`;
  }
  const until = standing.resetsAt === null
    ? ""
    : ` до ${standing.resetsAt.toLocaleString("ru-RU", { dateStyle: "long", timeStyle: "short", timeZone: "UTC" })} по UTC`;
  // OpenRouter's limit is set on the key itself, everyone else's comes with the plan.
  const limitUrl = provider === "openrouter" ? keyUrl : paymentUrl;
  return `${name} принял ключ, но его лимит исчерпан${until}. Проверить или увеличить: ${limitUrl}`;
}

type KeyOutcome = { readonly apiKey: string } | { readonly next: "provider" };

async function askProviderKey(provider: ModelProvider, dependencies: ModelSetupDependencies): Promise<KeyOutcome> {
  const { checkKey, log, output, progress, prompts } = dependencies;
  const name = PROVIDER_NAMES[provider];
  const guide = PROVIDER_GUIDES[provider];
  output.info(`Ключ ${name}: ${guide.keyUrl}`);
  output.info(`${guide.payment} Оплата: ${guide.paymentUrl}`);

  for (;;) {
    const answer = await askCheckedKey({
      check: (key) => checkKey(provider, key),
      log,
      message: `Вставьте ключ ${name}`,
      // A service chosen by mistake refuses every key of the right one; without this there is no way back.
      optional: true,
      prompts,
      skipMeaning: "выбрать другой сервис",
    });
    if (answer === null) return { next: "provider" };
    const { key } = answer;
    let { verdict } = answer;
    let next: NextAction;
    do {
      next = await decideAboutKey(provider, verdict, dependencies);
      if (next === "retry") {
        verdict = await examineKey(() => progress.step(`Проверяем ключ ${name}`, () => checkKey(provider, key)));
      }
    } while (next === "retry");
    if (next === "continue") return { apiKey: key };
    if (next === "provider") return { next };
  }
}

async function decideAboutKey(
  provider: ModelProvider,
  verdict: KeyVerdict<ProviderKeyStanding>,
  { output, prompts }: ModelSetupDependencies,
): Promise<NextAction> {
  if (verdict.kind === "failed") {
    output.failure(verdict.error);
    return await askNextAction(prompts, ["retry", "key", "provider"], verdict.error);
  }
  if (verdict.result.kind === "accepted") {
    output.success(`${PROVIDER_NAMES[provider]} принял ключ`);
    return "continue";
  }
  output.warning(describeStanding(provider, verdict.result));
  return await askNextAction(prompts, ["retry", "continue", "key", "provider"]);
}

type Change = { readonly next: "key" | "provider" };

async function loadModels(
  provider: ModelProvider,
  apiKey: string,
  { listModels, output, progress, prompts }: ModelSetupDependencies,
): Promise<Change | { readonly models: readonly NormalizedModel[] }> {
  for (;;) {
    try {
      return {
        models: await progress.step(
          `Получаем список моделей ${PROVIDER_NAMES[provider]}`,
          () => listModels(provider, apiKey),
        ),
      };
    } catch (error) {
      if (isCancellation(error)) throw error;
      output.failure(error);
      const next = await askNextAction(prompts, ["retry", "key", "provider"], error);
      if (next !== "retry") return { next };
    }
  }
}

async function chooseWorkingModel(
  provider: ModelProvider,
  apiKey: string,
  models: readonly NormalizedModel[],
  dependencies: ModelSetupDependencies,
): Promise<Change | ModelSetupResult> {
  const { output, progress, prompts, validateModel } = dependencies;
  for (;;) {
    const model = await chooseModel(models, dependencies);
    const { reasoning, reasoningSelection } = await chooseReasoning(model, prompts);
    let next: "key" | "model" | "provider" | "retry";
    do {
      try {
        await progress.step(
          `Проверяем, что ${model.displayName} отвечает`,
          () => validateModel(provider, apiKey, model, reasoning),
        );
        return { apiKey, model, provider, reasoning, reasoningSelection };
      } catch (error) {
        if (isCancellation(error)) throw error;
        output.failure(error);
        next = await askNextAction(
          prompts,
          models.length > 1 ? ["retry", "model", "key", "provider"] : ["retry", "key", "provider"],
          error,
        );
      }
    } while (next === "retry");
    if (next !== "model") return { next };
  }
}

async function chooseProvider(prompts: PromptAdapter): Promise<ModelProvider> {
  return await prompts.select("Через какой сервис Osinara будет получать ответы модели?", PROVIDER_CHOICES);
}

export async function runModelSetup(dependencies: ModelSetupDependencies): Promise<ModelSetupResult> {
  const { output, prompts } = dependencies;
  output.heading("Модель");
  output.info("Osinara думает с помощью языковой модели. Её предоставляет отдельный сервис: у него нужен аккаунт и ключ.");
  let provider = await chooseProvider(prompts);
  for (;;) {
    const key = await askProviderKey(provider, dependencies);
    if ("next" in key) {
      provider = await chooseProvider(prompts);
      continue;
    }
    const catalog = await loadModels(provider, key.apiKey, dependencies);
    const outcome = "next" in catalog
      ? catalog
      : await chooseWorkingModel(provider, key.apiKey, catalog.models, dependencies);
    if (!("next" in outcome)) return outcome;
    if (outcome.next === "provider") provider = await chooseProvider(prompts);
  }
}

const VOICE_SKIPPED: Readonly<Record<VoiceSetupDependencies["purpose"], string>> = {
  install: "Без ключа Osinara понимает только текст. Подключить голосовые можно и позже: sudo osinara config",
  reconfigure: "Без ключа голосовые перестанут расшифровываться: прежний ключ Groq удалится с сервера.",
};

export async function runVoiceSetup(dependencies: VoiceSetupDependencies): Promise<string | null> {
  const { log, output, progress, prompts, purpose, validateGroq } = dependencies;
  output.heading("Голосовые сообщения");
  output.info("Голосовые превращает в текст отдельный сервис Groq. Начать можно бесплатно.");
  output.info(`Ключ Groq: ${GROQ_KEY_URL}`);
  output.info(VOICE_SKIPPED[purpose]);

  for (;;) {
    const answer = await askCheckedKey({
      check: validateGroq,
      log,
      message: "Вставьте ключ Groq",
      optional: true,
      prompts,
    });
    if (answer === null) return null;
    const { key } = answer;
    let { verdict } = answer;
    while (verdict.kind === "failed") {
      output.failure(verdict.error);
      const next: "key" | "retry" | "skip" = await prompts.select("Что делаем дальше?", [
        { label: ACTION_LABELS.retry, value: "retry" },
        { label: ACTION_LABELS.key, value: "key" },
        { label: "Продолжить без голосовых сообщений", value: "skip" },
      ], { defaultValue: isKeyRejection(verdict.error) ? "key" : "retry" });
      if (next === "skip") return null;
      if (next === "key") break;
      verdict = await examineKey(() => progress.step("Проверяем ключ Groq", () => validateGroq(key)));
    }
    if (verdict.kind === "checked") {
      output.success("Groq принял ключ: голосовые будут расшифровываться");
      return key;
    }
  }
}
