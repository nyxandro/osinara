/**
 * The model question: a short list as it is, a long one as recommendations with a search.
 *
 * Exports:
 * - `chooseModel`: one model of a provider's catalog.
 * - `describeModel`: the note next to a model's name, everything that may change the choice.
 */
import type { InstallerOutput, NormalizedModel, PromptAdapter } from "./contracts.js";
import { InstallerError } from "./errors.js";

/** More rows than this do not fit a terminal window together with the question. */
const SHORT_LIST_MODELS = 15;
/** How many of the provider's first models stand in for recommendations it does not give. */
const LEADING_MODELS = 8;
const PRICE_DECIMALS = 3;

const RESTRICTION_NOTES: Readonly<Record<NonNullable<NormalizedModel["restriction"]>, string>> = {
  "free-daily-limit": "мало запросов в день",
  "trains-on-requests": "обучается на ваших сообщениях",
};

function formatPrice(price: NonNullable<NormalizedModel["priceUsdPerMillionTokens"]>): string {
  if (price.input === 0 && price.output === 0) return "бесплатно";
  return [price.input, price.output].map((value) => `$${Number(value.toFixed(PRICE_DECIMALS))}`).join(" / ");
}

export function describeModel(model: NormalizedModel): string {
  const { expiresOn, priceUsdPerMillionTokens: price, restriction } = model;
  return [
    ...(price === undefined ? [] : [formatPrice(price)]),
    model.supportsImageInput ? "видит картинки" : "только текст",
    ...(restriction === undefined ? [] : [RESTRICTION_NOTES[restriction]]),
    ...(expiresOn === undefined ? [] : [`отключат ${expiresOn.split("-").reverse().join(".")}`]),
  ].join(", ");
}

export async function chooseModel(
  models: readonly NormalizedModel[],
  { output, prompts }: { readonly output: InstallerOutput; readonly prompts: PromptAdapter },
): Promise<NormalizedModel> {
  const [first, ...others] = models;
  if (first !== undefined && others.length === 0) {
    output.info(`С этим ключом работает одна модель: ${first.displayName}, ${describeModel(first)}`);
    return first;
  }
  if (models.some(({ priceUsdPerMillionTokens: price }) => price !== undefined)) {
    output.info("Цена указана за миллион токенов, вопрос / ответ. Токен — короткий кусочек слова.");
  }

  const options = models.map((model) => ({ label: model.displayName, note: describeModel(model), value: model.id }));
  const recommended = options.filter((_option, index) => models[index]!.isRecommended === true);
  const id = options.length <= SHORT_LIST_MODELS
    ? await prompts.select("Какую модель использовать?", options.map(({ label, note, value }) => ({
      label: `${label} — ${note}`,
      value,
    })))
    : await prompts.searchSelect("Какую модель использовать?", {
      all: options,
      recommended: recommended.length > 0 ? recommended : options.slice(0, LEADING_MODELS),
      recommendedTitle: recommended.length > 0
        ? "Рекомендуемые сейчас"
        : "Первые в списке поставщика",
    });
  const chosen = models.find((model) => model.id === id);
  if (chosen === undefined) {
    throw new InstallerError("OSINARA_INSTALL_MODEL_SELECTION_INVALID", "Выбранной модели нет в списке поставщика");
  }
  return chosen;
}
