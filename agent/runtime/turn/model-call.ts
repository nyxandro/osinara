/**
 * One model step: a single streamed model call, its inactivity windows and its recovery.
 *
 * Exports:
 * - `MODEL_INACTIVITY_TIMEOUT`: five minutes to the first output, then at most five minutes between
 *   outputs. Long reasoning is fine while it keeps streaming.
 * - `callStepModel`: calls the model for one step and returns the assistant message and its tool
 *   calls; tool calls are executed afterwards by the turn, never inside the call.
 * - `EMPTY_RESPONSE_NUDGE`, `REASONING_EXHAUSTED_NUDGE`: the wire-only notices of the one reissue
 *   after an empty answer or after an output limit spent on reasoning alone.
 * - `assistantStepText`: the visible text of a step's response.
 *
 * Recovery, in order:
 * - AI SDK's own transport retries cover a request that never got a response (its default, 2).
 * - A provider still refusing after them is an outage: the call is repeated with growing pauses for as
 *   long as the turn's patience allows (`model-outage.ts`), each repeat with its own inactivity windows.
 * - A `retry`-class failure — a stream broken after it started, an inactivity window — repeats the
 *   call up to three attempts with exponential backoff. No side effect can repeat: tools run later.
 *   After them a patient turn waits for the model as in an outage; any other turn fails.
 * - An empty answer, or one whose output limit went on reasoning before any word, is reissued once
 *   with its notice appended to that request only. The answer to it is not checked by `checkAnswer`.
 * - A final answer the application's check refuses (`checkAnswer`) goes back as well: the model
 *   gets its own answer and the notice, and may call tools before answering again. The corrected
 *   answer is checked as well; the check itself bounds how often an answer goes back.
 * On the Anthropic protocol every attempt carries prompt-cache breakpoints (`prompt-cache.ts`).
 *
 * The runtime owns both inactivity windows over the parts it reads, so the first window also covers
 * the wait for response headers (AI SDK 7.0.60 starts its own after them) and no window runs while
 * tools execute.
 * Contains code adapted from eve 0.40.0 (Apache-2.0); see THIRD_PARTY_NOTICES.md.
 */
import { NoOutputGeneratedError, streamText, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import type { SharedV4ProviderOptions } from "@ai-sdk/provider";

import { AppError } from "../../lib/app-error.js";
import {
  classifyModelCallError,
  EmptyModelResponseError,
  isModelTransportExhausted,
  ModelInactivityError,
  normalizeModelCallError,
  TurnCancelledError,
} from "./model-errors.js";
import {
  createModelOutageWait, mayStillWait, pauseOrCancel, REAL_TIMING, type ModelCallTiming, type ModelOutagePatience,
} from "./model-outage.js";
import { markPromptCache, usesAnthropicPromptCache } from "./prompt-cache.js";

export const MODEL_INACTIVITY_TIMEOUT = Object.freeze({ firstOutputMs: 5 * 60 * 1000, gapMs: 5 * 60 * 1000 });
export const EMPTY_RESPONSE_NUDGE =
  "Your previous reply was empty and was not delivered. Answer now from the tool results above; do not re-run tools or mention this notice.";
export const REASONING_EXHAUSTED_NUDGE =
  "Your previous reply spent its whole output limit on reasoning and was not delivered. Keep your reasoning short this time: answer or call the next tool right away; do not mention this notice.";

const MODEL_CALL_MAX_ATTEMPTS = 3;
const CORRECTION_WAIT_MS = 2 * 60 * 1000;
const MODEL_CALL_RETRY_BASE_DELAY_MS = 500;
const MODEL_CALL_RETRY_JITTER_MS = 250;
// Output that proves the model is generating; metadata and empty deltas do not.
const CONTENT_PART_TYPES = new Set(["text-delta", "reasoning-delta", "tool-input-delta", "tool-call", "file"]);

export interface StepModelCall {
  readonly abortSignal: AbortSignal;
  /**
   * The application's check of a final answer (a step without tool calls). A returned notice sends
   * the answer back to the model with that notice, and what the model writes is checked again;
   * `undefined` accepts it. The check must accept at some point: nothing else ends the corrections.
   */
  readonly checkAnswer?: (text: string) => Promise<string | undefined>;
  readonly inactivity: { readonly firstOutputMs: number; readonly gapMs: number };
  readonly messages: readonly ModelMessage[];
  readonly model: LanguageModel;
  /**
   * The visible text of this call written so far, on every piece of it; reasoning never comes here.
   * A call made again starts over, announced with an empty text at the failure (before any pause)
   * and before an answer the check sent back is written again. Presentation only: it must not
   * wait, and its failure is logged, never the call's.
   */
  readonly onTextDelta?: (textSoFar: string) => void;
  /** How long the call waits for a provider that refuses every request. */
  readonly outagePatience: ModelOutagePatience;
  readonly providerOptions: SharedV4ProviderOptions | undefined;
  readonly system: string;
  readonly toolChoice: "none" | undefined;
  readonly tools: ToolSet;
}

export interface StepToolCall {
  readonly input: unknown;
  /** Set when AI SDK refused the call before it could run: its input failed the schema, or no such tool. */
  readonly refused?: { readonly error: unknown };
  readonly toolCallId: string;
  readonly toolName: string;
}

export interface StepModelResponse {
  readonly finishReason: string;
  /** The assistant message as AI SDK built it, provider metadata included. */
  readonly messages: ModelMessage[];
  readonly text: string;
  readonly toolCalls: readonly StepToolCall[];
  readonly usage: unknown;
}

/** The step's visible text: the last assistant message that has any. */
export function assistantStepText(messages: readonly ModelMessage[]): string {
  for (const message of [...messages].reverse()) {
    if (message.role !== "assistant") continue;
    const text = typeof message.content === "string"
      ? message.content
      : message.content.map((part) => part.type === "text" ? part.text : "").join("");
    if (text.trim().length > 0) return text;
  }
  return "";
}

/** Tells the listener what the person may see now; a failing listener never costs the call. */
function showText(input: StepModelCall, textSoFar: string, failed: { reported: boolean }): void {
  if (input.onTextDelta === undefined) return;
  try {
    input.onTextDelta(textSoFar);
  } catch (error) {
    // Showing the text as it is written must never cost the answer itself.
    if (!failed.reported) {
      console.error(JSON.stringify({ code: "AGENT_MODEL_TEXT_LISTENER_FAILED", error: error instanceof Error ? error.message : String(error) }));
    }
    failed.reported = true;
  }
}

async function callOnce(input: StepModelCall, trailing: readonly ModelMessage[]): Promise<StepModelResponse> {
  if (input.abortSignal.aborted) throw new TurnCancelledError({ cause: input.abortSignal.reason });
  const watchdog = new AbortController();
  let timer = setTimeout(() => watchdog.abort(new ModelInactivityError("AGENT_MODEL_FIRST_CHUNK_TIMEOUT")), input.inactivity.firstOutputMs);
  const restartGap = () => {
    clearTimeout(timer);
    timer = setTimeout(() => watchdog.abort(new ModelInactivityError("AGENT_MODEL_STREAM_TIMEOUT")), input.inactivity.gapMs);
  };
  const failure = (error: unknown): unknown => {
    if (input.abortSignal.aborted) return new TurnCancelledError({ cause: input.abortSignal.reason });
    if (watchdog.signal.aborted) return watchdog.signal.reason;
    if (NoOutputGeneratedError.isInstance(error)) return new EmptyModelResponseError({ cause: error });
    return normalizeModelCallError(error);
  };
  let textSoFar = "";
  const listener = { reported: false };
  try {
    const sent: ModelMessage[] = [...input.messages, ...trailing];
    const request = usesAnthropicPromptCache(input.model)
      ? markPromptCache({ messages: sent, system: input.system, tools: input.tools })
      : { messages: sent, system: input.system, tools: input.tools };
    const result = streamText({
      abortSignal: AbortSignal.any([input.abortSignal, watchdog.signal]),
      instructions: request.system,
      messages: request.messages,
      model: input.model,
      // Errors reach the turn through the stream; AI SDK's default would print them a second time.
      onError: () => {},
      providerOptions: input.providerOptions,
      toolChoice: input.toolChoice,
      tools: request.tools,
    });
    for await (const part of result.stream) {
      if (part.type === "error") throw part.error;
      if (part.type === "abort") throw watchdog.signal.reason ?? input.abortSignal.reason;
      const delta = "text" in part && typeof part.text === "string" ? part.text : "delta" in part ? part.delta : undefined;
      if (CONTENT_PART_TYPES.has(part.type) && (typeof delta !== "string" || delta.length > 0)) restartGap();
      if (part.type === "text-delta" && typeof delta === "string" && delta.length > 0 && input.onTextDelta !== undefined) {
        textSoFar += delta;
        showText(input, textSoFar, listener);
      }
    }
    const [messages, toolCalls, finishReason, usage] = await Promise.all([
      result.responseMessages, result.toolCalls, result.finishReason, result.usage,
    ]);
    const text = assistantStepText(messages);
    if (toolCalls.length === 0 && text.length === 0) throw new EmptyModelResponseError();
    return {
      finishReason,
      messages: [...messages],
      text,
      toolCalls: toolCalls.map((call) => ({
        input: call.input,
        ...(call.invalid === true ? { refused: { error: call.error } } : {}),
        toolCallId: call.toolCallId,
        toolName: call.toolName,
      })),
      usage,
    };
  } catch (error) {
    // The broken text must not stay on screen through a pause for the hub or another attempt.
    if (textSoFar.length > 0) showText(input, "", listener);
    throw failure(error);
  } finally {
    clearTimeout(timer);
  }
}

async function callWithRetries(input: StepModelCall, trailing: readonly ModelMessage[], timing: ModelCallTiming) {
  const patience = input.outagePatience;
  const outage = createModelOutageWait(input.abortSignal, patience, timing);
  for (let attempt = 1; ; ) {
    try {
      const response = await callOnce(input, trailing);
      outage.answered();
      return response;
    } catch (error) {
      const broken = classifyModelCallError(error) === "retry";
      if (broken && attempt < MODEL_CALL_MAX_ATTEMPTS) {
        // A model that hangs holds a call for minutes: an update must not wait through another one.
        if (!await mayStillWait(patience)) throw error;
        const backoff = MODEL_CALL_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1) + Math.floor(timing.random() * MODEL_CALL_RETRY_JITTER_MS);
        await pauseOrCancel(timing, backoff, input.abortSignal);
        attempt += 1;
      } else {
        const unavailable = isModelTransportExhausted(error) || (broken && patience.outlastsBrokenAnswers);
        if (!unavailable || !await outage.pause()) throw error;
      }
      if (input.abortSignal.aborted) throw new TurnCancelledError({ cause: input.abortSignal.reason });
    }
  }
}

/** The notice of the one reissue this failure earns, if it earns one. */
function reissueNotice(error: unknown): string | undefined {
  if (error instanceof EmptyModelResponseError) return EMPTY_RESPONSE_NUDGE;
  if (error instanceof AppError && error.code === "AGENT_MODEL_REASONING_EXHAUSTED") return REASONING_EXHAUSTED_NUDGE;
  return undefined;
}

/**
 * A final answer the application refuses goes back to the model with its own text and the notice,
 * until the check accepts one. Each time only the latest text goes back: the model must not copy a
 * slip it has already corrected. A failed correction keeps the refused answer: it is still an
 * answer, and the application shows the person what it could not deliver. A cancellation is never
 * turned into an answer.
 */
async function checkedAnswer(input: StepModelCall, answer: StepModelResponse, timing: ModelCallTiming): Promise<StepModelResponse> {
  let response = answer;
  for (;;) {
    const notice = await answerNotice(input, response);
    if (notice === undefined) return response;
    showText(input, "", { reported: false });
    const corrected = await correctedAnswer(input, response, notice, timing);
    if (corrected === null) return response;
    response = corrected;
  }
}

async function answerNotice(input: StepModelCall, response: StepModelResponse): Promise<string | undefined> {
  if (input.checkAnswer === undefined || response.toolCalls.length > 0 || response.text.trim().length === 0) return undefined;
  try {
    return await input.checkAnswer(response.text);
  } catch (error) {
    // The model has answered; a failing check (its storage, say) must not read as a model outage.
    throw new AppError("AGENT_ANSWER_CHECK_FAILED", "Не удалось проверить файлы ответа. Попробуйте отправить запрос ещё раз", { cause: error });
  }
}

/** What the model wrote in place of a refused answer, or `null` when it could not. */
async function correctedAnswer(
  input: StepModelCall, refused: StepModelResponse, notice: string, timing: ModelCallTiming,
): Promise<StepModelResponse | null> {
  const patience = input.outagePatience;
  // The refused answer is ready: it does not lie for an hour because the model went away before correcting it.
  const correction: StepModelCall = { ...input, outagePatience: {
    ...patience, outlastsBrokenAnswers: false, until: (startedAt) => Math.min(patience.until(startedAt), startedAt + CORRECTION_WAIT_MS),
  } };
  try {
    return await callWithRetries(correction, [{ role: "assistant", content: refused.text }, { role: "user", content: notice }], timing);
  } catch (error) {
    if (error instanceof TurnCancelledError) throw error;
    console.error(JSON.stringify({
      code: "AGENT_ANSWER_CHECK_CORRECTION_FAILED",
      errorCode: error instanceof AppError ? error.code : null,
      errorName: error instanceof Error ? error.name : "UnknownError",
    }));
    return null;
  }
}

export async function callStepModel(input: StepModelCall, timing: ModelCallTiming = REAL_TIMING): Promise<StepModelResponse> {
  let response: StepModelResponse;
  try {
    response = await callWithRetries(input, [], timing);
  } catch (error) {
    const notice = reissueNotice(error);
    if (notice === undefined) throw error;
    // A call earns one reissue: an answer that already used it is not sent back again.
    return await callWithRetries(input, [{ role: "user", content: notice }], timing);
  }
  return await checkedAnswer(input, response, timing);
}
