/**
 * Configured language-model smoke validator.
 *
 * Exports:
 * - `ModelProviderSmokeOptions`: explicit config, credential, fetch, timeout, and log dependencies.
 * - `validateModelProviderSmoke`: verifies that the model calls a tool and answers after its result.
 *
 * Key constructs:
 * - The request is the kind the agent itself sends: the real transport, automatic tool choice. Several
 *   providers refuse a forced tool, which the agent never asks for.
 * - No retries, one deadline: a person watches this check and decides what to do next.
 * - Every failure is named by its reason; a model that ignored the tool is told apart from the rest.
 */
import { APICallError } from "@ai-sdk/provider";
import type { FetchFunction } from "@ai-sdk/provider-utils";
import { generateText, stepCountIs, tool } from "ai";
import { z } from "zod";

import { AppError } from "../app-error.js";
import type { ModelProviderConfig } from "../model-provider-config-schema.js";
import { createConfiguredLanguageModel } from "../model-transport.js";
import type { ProviderId } from "./provider-catalog-types.js";
import { failureReasonFromResponse, PROVIDER_NAMES, providerFailure } from "./provider-failure.js";

/** A model that thinks before each of the two answers can take over half a minute. */
const MAX_SMOKE_TIMEOUT_MS = 120_000;
/** The call, the answer, and room for a model that calls the tool once more than asked. */
const MAX_SMOKE_STEPS = 3;
const SMOKE_TOOL_NAME = "confirm_model_provider";
const SMOKE_TOOL_VALUE = "OSINARA_MODEL_PROVIDER_SMOKE_READY";
const SMOKE_FINAL_TEXT = "OSINARA_MODEL_PROVIDER_SMOKE_OK";
const SMOKE_PROMPT = [
  `Call ${SMOKE_TOOL_NAME} once with value ${SMOKE_TOOL_VALUE}.`,
  `After its result, answer exactly ${SMOKE_FINAL_TEXT}.`,
].join(" ");

export interface ModelProviderSmokeOptions {
  readonly apiKey: string;
  readonly config: ModelProviderConfig;
  readonly fetch: FetchFunction;
  /** Technical records of each call; without it they go to the process console. */
  readonly log?: (record: Record<string, unknown>) => void;
  readonly timeoutMs: number;
}

/** Runs the smallest agent loop that proves both tool calling and the continuation after it. */
export async function validateModelProviderSmoke(
  options: ModelProviderSmokeOptions,
): Promise<void> {
  if (
    !Number.isInteger(options.timeoutMs)
    || options.timeoutMs < 1
    || options.timeoutMs > MAX_SMOKE_TIMEOUT_MS
  ) {
    throw new AppError(
      "AGENT_PROVIDER_SMOKE_TIMEOUT_INVALID",
      `Время проверки модели должно быть целым числом от 1 до ${MAX_SMOKE_TIMEOUT_MS} мс`,
    );
  }

  const { config } = options;
  const primary = config.agent.models.primary;
  const model = createConfiguredLanguageModel({
    apiKey: options.apiKey,
    fetch: options.fetch,
    log: options.log,
    maxOutputTokens: primary.maxOutputTokens,
    modelId: primary.id,
    transport: config.agent.transport,
  });
  let accepted = false;
  const deadline = AbortSignal.timeout(options.timeoutMs);
  let text: string;
  try {
    ({ text } = await generateText({
      abortSignal: deadline,
      maxRetries: 0,
      model,
      prompt: SMOKE_PROMPT,
      stopWhen: stepCountIs(MAX_SMOKE_STEPS),
      tools: {
        [SMOKE_TOOL_NAME]: tool({
          execute: async ({ value }) => {
            accepted = value === SMOKE_TOOL_VALUE;
            return { accepted };
          },
          inputSchema: z.object({ value: z.literal(SMOKE_TOOL_VALUE) }).strict(),
        }),
      },
    }));
  } catch (error) {
    throw translateSmokeFailure(error, config.provider, deadline.aborted);
  }

  const name = PROVIDER_NAMES[config.provider];
  if (!accepted) {
    throw new AppError(
      "AGENT_PROVIDER_SMOKE_TOOL_NOT_CALLED",
      `Модель ${primary.id} ответила, но не вызвала инструмент. Без инструментов Osinara не сможет искать, напоминать и запоминать`,
      { details: { source: config.provider } },
    );
  }
  // Models wrap the phrase in quotes, code marks or their own thinking; the phrase itself is the proof.
  if (!text.trim().includes(SMOKE_FINAL_TEXT)) {
    throw new AppError(
      "AGENT_PROVIDER_SMOKE_ANSWER_INVALID",
      `Модель ${primary.id} у ${name} вызвала инструмент, но не выполнила простую просьбу после него`,
      { details: { answerCharacters: text.length, source: config.provider } },
    );
  }
}

function translateSmokeFailure(error: unknown, providerId: ProviderId, timedOut: boolean): AppError {
  if (timedOut) return providerFailure("timeout", providerId, { cause: error });
  if (APICallError.isInstance(error)) {
    if (error.statusCode === undefined) return providerFailure("network", providerId, { cause: error });
    const { providerText, reason } = failureReasonFromResponse(
      providerId,
      error.statusCode,
      error.responseBody ?? "",
    );
    // The key has just been accepted, and NeuralDeep also answers 401 to a model outside the key.
    const actual = providerId === "neuraldeep" && reason === "key-rejected" ? "access-denied" : reason;
    return providerFailure(actual, providerId, { cause: error, providerText, statusCode: error.statusCode });
  }
  if (error instanceof AppError) {
    // The transport explains these to a person in a chat ("split the task"), which means nothing here.
    return new AppError(
      "AGENT_PROVIDER_SMOKE_ANSWER_INCOMPLETE",
      `Модель у ${PROVIDER_NAMES[providerId]} начала отвечать, но не довела ответ до конца`,
      { cause: error, details: { source: providerId, transportCode: error.code } },
    );
  }
  // The SDK names a broken connection itself only when `fetch` gave it a deeper cause.
  if (error instanceof TypeError && error.message === "fetch failed") {
    return providerFailure("network", providerId, { cause: error });
  }
  return new AppError(
    "AGENT_PROVIDER_SMOKE_FAILED",
    `Проверка модели у ${PROVIDER_NAMES[providerId]} прервалась из-за непредвиденной ошибки`,
    { cause: error, details: { source: providerId } },
  );
}
