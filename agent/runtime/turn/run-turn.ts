/**
 * The turn loop: model step, tool calls, history — journaled so a restart continues where it stopped.
 *
 * Exports:
 * - `runTurn`: runs a created turn to its end, to a wait for a person, or to a failure.
 * - `TurnRuntime`, `TurnObserver`, `TurnOutcome`: what the loop needs and what it reports.
 *
 * One step:
 * 1. Without a recorded response for this step, the agent's `stepStarted` runs, the model is
 *    called and its response and tool calls are recorded in one transaction. A recorded response
 *    is never requested again. A final answer the agent's `checkFinalAnswer` refuses goes back to
 *    the model within that call, before anything is recorded (`model-call.ts`), at most twice per
 *    turn, answers the model writes after calling tools included.
 * 2. The step's text goes to the channel once.
 * 3. Planned calls run concurrently; a call that waits for a person parks the turn.
 * 4. The turn input (on the first write), the step's messages and its tool results are appended
 *    to history together with the step's completion.
 * A continuation turn first settles the parked step it resumes (see `turn-start.ts`).
 *
 * - The step limit is a direct check with Osinara's code.
 * - A failing instruction resolver or turn-start handler fails the turn before any model call.
 * - The tool results of a continuation are written to history before its first model call, so a
 *   failing model call cannot hide that an approved tool already ran.
 * - A delegated child's tools see their caller as `session.parent`.
 * Contains code adapted from eve 0.40.0 (Apache-2.0); see THIRD_PARTY_NOTICES.md.
 */
import type { ModelMessage, ToolSet } from "ai";
import type { Pool } from "pg";

import { AppError } from "../../lib/app-error.js";
import type { RuntimeAgent, StepModelSelection } from "../agent-definition.js";
import {
  appendSessionHistory, loadSessionHistory, recordCompactionSummaryRefusal, replaceSessionHistory, saveCompactionCounters,
  type SessionHistory,
} from "../history/history-repository.js";
import { renderPendingApprovalsNote } from "../hitl/input-requests.js";
import type { InputRequest } from "../hitl/types.js";
import { preparedSystemPrompt } from "../prompt/system-prompt.js";
import { instructionTurnMessages, resolveTurnInstructions, turnInputMessages } from "../prompt/turn-instructions.js";
import type { SessionParent } from "../context.js";
import type { RuntimeSandboxSession } from "../sandbox/types.js";
import { clearReadFileState, sessionToolState } from "../session/tool-state.js";
import type { ToolContext, ToolDefinition } from "../tool.js";
import { finalOutputTool, FINAL_OUTPUT_TOOL_NAME } from "../tools/delegate.js";
import { runChildTurn } from "./child-turns.js";
import {
  claimTurn, completeStep, findTurnCaller, finishTurn, inJournalTransaction, loadStep, loadTurn, markFinishObserved,
  markHistoryStarted, markInputPresented, markStepTextEmitted, parkToolCall, parkTurn, recordStep, savePreparedTurn,
  sessionAwaitsApproval, updateToolCall, type JournalDatabase,
} from "./journal-repository.js";
import { estimateFrameTokens } from "./compaction-estimate.js";
import {
  compactionSettings, compactMessages, providerCountStatus, shouldCompact, todoCompactionMessage, type CompactionSummaryRequest,
  type PromptMeasurement,
} from "./compaction.js";
import { assistantStepText, MODEL_INACTIVITY_TIMEOUT, type StepModelCall, type StepModelResponse } from "./model-call.js";
import { isRequestRefusal, modelCallFailure, normalizeModelCallError, TurnCancelledError } from "./model-errors.js";
import type { ModelOutagePatience } from "./model-outage.js";
import { orderStepTools, toModelToolSet } from "./model-tools.js";
import { executeStepCalls, planStepCalls, type CallJournal } from "./step-calls.js";
import { failParkedTurn, failTurn, ParkedTurnTakenOver } from "./turn-failure.js";
import { storedTurnOutcome } from "./turn-observation.js";
import { createStepSkillAccess, prepareTurnSkills } from "./turn-skills.js";
import { isEmptyDelivery, stepHistoryMessages, stepTextEvents } from "./step-history.js";
import type { ToolResultOutput } from "./tool-calls.js";
import type { PreparedTurn, ToolCallRecord, TurnRecord } from "./turn-types.js";

export type TurnOutcome =
  | { readonly status: "completed"; readonly text: string | null }
  | { readonly status: "waiting_input"; readonly requests: readonly InputRequest[] }
  | { readonly status: "failed"; readonly code: string; readonly message: string }
  | { readonly status: "cancelled" };

/** Handlers see the turn as it was claimed; a thrown error fails the turn unless noted. */
export interface TurnObserver {
  /** Before the turn's instructions are resolved; runs again if the process died before they were saved. */
  turnStarted(turn: TurnRecord): Promise<void>;
  stepText(event: { readonly finishReason: string; readonly message: string | null; readonly stepIndex: number; readonly turn: TurnRecord }): Promise<void>;
  /**
   * The visible text of a step's model call written so far, on every piece of it. It must return at
   * once: the model's stream does not wait for it, and its failure is logged, never the turn's.
   */
  stepTextProgress?(event: { readonly stepIndex: number; readonly textSoFar: string; readonly turn: TurnRecord }): void;
  toolsStarted(event: { readonly calls: readonly ToolCallRecord[]; readonly stepIndex: number; readonly turn: TurnRecord }): Promise<void>;
  /**
   * The turn is already parked; a failure here fails it, so no request stays without its buttons.
   * A process that died before this returned leaves it to recovery, which presents it again.
   */
  inputRequested(event: { readonly requests: readonly InputRequest[]; readonly stepIndex: number; readonly turn: TurnRecord }): Promise<void>;
  /**
   * After the outcome is stored; a failure here reaches the caller, the outcome stays. A process
   * that died before this returned leaves it to recovery, which runs it once more.
   */
  turnFinished(event: { readonly outcome: TurnOutcome; readonly turn: TurnRecord }): Promise<void>;
}

export interface TurnRuntime {
  readonly agent: RuntimeAgent;
  readonly callModel: (input: StepModelCall) => Promise<StepModelResponse>;
  readonly database: JournalDatabase & Pick<Pool, "query">;
  readonly observer: TurnObserver;
  readonly runnerId: string;
  readonly sandbox: (session: { readonly auth: TurnRecord["auth"]; readonly id: string }) => Promise<RuntimeSandboxSession>;
  /** The one summary call of a history compaction (`summarizeWithModel`). */
  readonly summarize: (request: CompactionSummaryRequest) => Promise<string>;
}

type AnyTools = Readonly<Record<string, ToolDefinition<any, any>>>;

// Model-facing: a delegating parent reads it as the result of its `agent` call.
function outputSchemaNotFulfilled(): AppError {
  return new AppError("AGENT_SUBAGENT_OUTPUT_SCHEMA_NOT_FULFILLED", "The agent could not produce a result matching the requested schema.");
}

// Model-facing: the child answered in prose; its research is in its history, only the form is wrong.
const OUTPUT_SCHEMA_REMINDER = `You answered in prose. Submit your final result by calling \`${FINAL_OUTPUT_TOOL_NAME}\` exactly once, with the fields of the requested structure, built from what you already found; do not start over.`;

function stepLimitExceeded(): AppError {
  return new AppError(
    "AGENT_TURN_MODEL_STEP_LIMIT_EXCEEDED",
    "Агент остановил выполнение, потому что запрос потребовал слишком много шагов. Разбейте задачу на части и повторите",
  );
}

function requirePrepared(turn: TurnRecord): PreparedTurn {
  if (turn.prepared === null) throw new Error(`AGENT_TURN_NOT_PREPARED: turn ${turn.id} has no prepared instructions`);
  return turn.prepared;
}

/** What a step's request carries besides its messages; compaction measures the same frame the model gets. */
interface StepFrame {
  readonly system: string;
  readonly tools: ToolSet;
}

function stepFrame(agent: RuntimeAgent, turn: TurnRecord, tools: AnyTools): StepFrame {
  return { system: preparedSystemPrompt(agent.basePrompt, requirePrepared(turn)), tools: toModelToolSet(orderStepTools(tools, agent.staticToolNames)) };
}

/** A delegated child's caller, as its tools and step hook see it, continuations included; one level deep. */
async function sessionParent(runtime: TurnRuntime, turn: TurnRecord): Promise<SessionParent | undefined> {
  if (turn.kind !== "subagent") return undefined;
  const caller = await findTurnCaller(runtime.database, turn.id);
  // Without its caller a child would run with the main agent's view of the session.
  if (caller === null) {
    throw new AppError("AGENT_SUBAGENT_CALLER_MISSING", "Не найден ход, который поручил эту подзадачу", { details: { turnId: turn.id } });
  }
  return {
    callId: caller.callId, rootSessionId: caller.turn.sessionId, sessionId: caller.turn.sessionId,
    turn: { id: caller.turn.id, kind: caller.turn.kind, sequence: caller.turn.sequence },
  };
}

function sessionOf(turn: TurnRecord, parent: SessionParent | undefined) {
  return {
    auth: turn.auth, id: turn.sessionId, ...(parent === undefined ? {} : { parent }),
    turn: { id: turn.id, kind: turn.kind, sequence: turn.sequence },
  };
}

function toolContexts(
  runtime: TurnRuntime, turn: TurnRecord, parent: SessionParent | undefined, abortSignal: AbortSignal,
  messages: readonly ModelMessage[],
) {
  const session = sessionOf(turn, parent);
  const state = sessionToolState(runtime.database, turn.sessionId);
  const skills = requirePrepared(turn).skills.map((skill) => skill.name);
  const { getSandbox, loadSkill } = createStepSkillAccess({
    granted: skills,
    openSandbox: () => runtime.sandbox({ auth: turn.auth, id: turn.sessionId }),
    resolveDefinitions: () => runtime.agent.resolveSkills({ channel: turn.channel, messages, session: { auth: turn.auth, id: turn.sessionId } }),
    tidy: turn.kind === "conversation",
  });
  return (call: { readonly callId: string; readonly toolName: string }): ToolContext => ({
    abortSignal, callId: call.callId, getSandbox, loadSkill, session, skills, state, toolName: call.toolName,
  });
}

function callJournal(runtime: TurnRuntime, turnId: string): CallJournal {
  return {
    markIntent: (callId) => updateToolCall(runtime.database, { callId, output: null, state: "intent", turnId }),
    park: (callId, request) => parkToolCall(runtime.database, { callId, request, turnId }),
    settle: (callId, state, output) => updateToolCall(runtime.database, { callId, output, state, turnId }),
  };
}

// The tools of one step; a child asked for structured output also gets `final_output`, last.
async function stepTools(runtime: TurnRuntime, turn: TurnRecord, messages: readonly ModelMessage[]): Promise<AnyTools> {
  const tools = await runtime.agent.resolveTools({ channel: turn.channel, messages, session: { auth: turn.auth, id: turn.sessionId } });
  const schema = turn.input.outputSchema;
  return schema === undefined ? tools : { ...tools, [FINAL_OUTPUT_TOOL_NAME]: finalOutputTool(schema) };
}

// A `final_output` call ends a structured child turn, even beside other calls.
function structuredOutput(turn: TurnRecord, response: readonly ModelMessage[]): { readonly value: unknown } | null {
  if (turn.input.outputSchema === undefined) return null;
  for (const message of response) {
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    const call = message.content.find((part) => part.type === "tool-call" && part.toolName === FINAL_OUTPUT_TOOL_NAME);
    if (call !== undefined && call.type === "tool-call" && call.input !== null && typeof call.input === "object") return { value: call.input };
  }
  return null;
}

function withOutputs(calls: readonly ToolCallRecord[]) {
  return calls.map((call) => {
    if (call.output === null) throw new Error(`AGENT_TURN_CALL_UNSETTLED: call ${call.callId} has no result`);
    return { callId: call.callId, output: call.output as ToolResultOutput, toolName: call.toolName };
  });
}

async function runCalls(runtime: TurnRuntime, input: {
  readonly calls: readonly ToolCallRecord[];
  readonly journalTurnId: string;
  /** The step's messages, as its tools were resolved from. */
  readonly messages: readonly ModelMessage[];
  readonly parent: SessionParent | undefined;
  readonly signal: AbortSignal;
  readonly stepIndex: number;
  readonly tools: AnyTools;
  readonly turn: TurnRecord;
}): Promise<ToolCallRecord[]> {
  const runnable = input.calls.filter((call) => call.state === "planned" || call.state === "intent");
  if (runnable.length === 0) return [...input.calls];
  await runtime.observer.toolsStarted({ calls: runnable, stepIndex: input.stepIndex, turn: input.turn });
  return await executeStepCalls({
    calls: input.calls,
    contextFor: toolContexts(runtime, input.turn, input.parent, input.signal, input.messages),
    delegateCall: (call) => runChildTurn(runtime, {
      call, journalTurnId: input.journalTurnId, parent: input.turn, run: runTurn, signal: input.signal,
    }),
    inputNotice: (call) => runtime.agent.toolInputNotice({ ...call, session: sessionOf(input.turn, input.parent) }),
    journal: callJournal(runtime, input.journalTurnId),
    tools: input.tools,
  });
}

async function prepareTurn(runtime: TurnRuntime, turn: TurnRecord): Promise<TurnRecord> {
  if (turn.prepared !== null) return turn;
  await runtime.observer.turnStarted(turn);
  const history = await loadSessionHistory(runtime.database, turn.sessionId);
  const context = {
    channel: turn.channel,
    messages: instructionTurnMessages(history.messages, turn.input),
    session: { auth: turn.auth, id: turn.sessionId },
    turnId: turn.id,
  };
  const [instructions, definitions] = await Promise.all([
    resolveTurnInstructions(runtime.agent.instructionResolvers, context),
    runtime.agent.resolveSkills(context),
  ]);
  const skills = prepareTurnSkills(definitions);
  const prepared: PreparedTurn = { instructions: instructions.system, skills, userInstructions: instructions.user };
  await savePreparedTurn(runtime.database, turn.id, prepared);
  return { ...turn, prepared };
}

/** A continuation runs the approved calls of the parked step and writes that step into history. */
async function settleParkedStep(
  runtime: TurnRuntime, turn: TurnRecord, parent: SessionParent | undefined, signal: AbortSignal,
): Promise<TurnRecord> {
  const parked = await loadTurn(runtime.database, turn.resumesTurnId!);
  const recorded = await loadStep(runtime.database, parked.id, parked.nextStepIndex);
  if (recorded === null || recorded.calls.some((call) => call.state === "awaiting_input")) {
    throw new Error(`AGENT_TURN_CONTINUATION_INVALID: turn ${parked.id} has no settled parked step`);
  }
  const history = await loadSessionHistory(runtime.database, turn.sessionId);
  const tools = await stepTools(runtime, turn, history.messages);
  const calls = await runCalls(runtime, {
    calls: recorded.calls, journalTurnId: parked.id, messages: history.messages, parent, signal, stepIndex: 0, tools, turn,
  });
  if (calls.some((call) => call.state === "awaiting_input")) {
    throw new Error(`AGENT_TURN_CONTINUATION_INVALID: a call of turn ${parked.id} still waits after its answer`);
  }
  const prepared = requirePrepared(turn);
  const context = turn.input.context.map((entry): ModelMessage => ({ role: "user", content: entry }));
  // The answer's context lines go before the restored transcript of the parked step.
  const messages = [
    ...prepared.userInstructions,
    ...context,
    ...stepHistoryMessages({ calls: withOutputs(calls), response: recorded.step.response }),
  ];
  await inJournalTransaction(runtime.database, async (client) => {
    await appendSessionHistory(client, { messages, sessionId: turn.sessionId, turnId: turn.id });
    await completeStep(client, parked.id, parked.nextStepIndex);
    await markHistoryStarted(client, turn.id);
  });
  return { ...turn, historyStarted: true };
}

/** Returns the compacted prompt messages, now the session's history, or `null` when none was needed. */
async function compactIfNeeded(runtime: TurnRuntime, input: {
  readonly history: SessionHistory;
  readonly measurement: PromptMeasurement;
  readonly messages: readonly ModelMessage[];
  readonly outagePatience: ModelOutagePatience;
  readonly selection: StepModelSelection;
  readonly signal: AbortSignal;
  readonly turn: TurnRecord;
}): Promise<ModelMessage[] | null> {
  const settings = {
    ...compactionSettings(input.selection.contextWindowTokens, runtime.agent.compactionThresholdPercent),
    restatedAfterCompaction: runtime.agent.restatedAfterCompaction,
  };
  if (providerCountStatus(input.messages, input.measurement) === "ignored") {
    console.warn(JSON.stringify({
      code: "AGENT_COMPACTION_PROVIDER_COUNT_IGNORED", inputTokens: input.measurement.counters.inputTokens,
      promptMessageCount: input.measurement.counters.promptMessageCount, sessionId: input.turn.sessionId, turnId: input.turn.id,
    }));
  }
  if (!shouldCompact(input.messages, settings, input.measurement)) return null;
  let compacted: ModelMessage[];
  // Set when the summary call itself failed for good: not an outage, not a cancelled turn.
  const summary: { refusal: AppError | null } = { refusal: null };
  try {
    compacted = await compactMessages(input.messages, settings, async (request) => {
      // A compaction may ask twice (`compaction.ts`); only the last call's failure decides.
      summary.refusal = null;
      try {
        return await runtime.summarize({
          ...request, abortSignal: input.signal, model: input.selection.model, outagePatience: input.outagePatience,
          providerOptions: input.selection.providerOptions,
        });
      } catch (error) {
        // The SDK retries the summary call itself and ends an outage in a RetryError with no status
        // of its own; normalized as the main call does, it is an outage, not a refusal.
        const failure = modelCallFailure(normalizeModelCallError(error));
        if (isRequestRefusal(failure)) summary.refusal = failure as AppError;
        throw failure;
      }
    }, input.measurement, input.history.compactionSummaryRefusals);
  } catch (error) {
    if (summary.refusal === null) throw modelCallFailure(error);
    // The turn fails, but the next message asks for a smaller summary (#331).
    const refused = new AppError(
      "AGENT_COMPACTION_SUMMARY_REFUSED",
      "История разговора стала слишком длинной, и сжать её не удалось. Отправьте сообщение ещё раз: следующая попытка сожмёт её сильнее",
      { cause: summary.refusal },
    );
    try {
      const refusals = await inJournalTransaction(runtime.database,
        (client) => recordCompactionSummaryRefusal(client, input.turn.sessionId));
      console.warn(JSON.stringify({
        code: "AGENT_COMPACTION_SUMMARY_REFUSED", causeCode: summary.refusal.code, refusals,
        sessionId: input.turn.sessionId, turnId: input.turn.id,
      }));
    } catch (recordError) {
      // The turn still fails with the refusal: a lost count only repeats this summary size once more.
      console.error(JSON.stringify({
        code: "AGENT_COMPACTION_SUMMARY_REFUSAL_RECORD_FAILED", causeCode: summary.refusal.code,
        error: recordError instanceof Error ? recordError.message : String(recordError),
        sessionId: input.turn.sessionId, turnId: input.turn.id,
      }));
    }
    throw refused;
  }
  const todo = todoCompactionMessage(input.history.todo);
  const messages = todo === undefined ? compacted : [...compacted, todo];
  // The turn input is part of the compacted history now, so it is not appended again. What the
  // model read is summarized away, so a write must read the file again.
  await inJournalTransaction(runtime.database, async (client) => {
    await replaceSessionHistory(client, { messages, sessionId: input.turn.sessionId, turnId: input.turn.id });
    await clearReadFileState(client, input.turn.sessionId);
    await markHistoryStarted(client, input.turn.id);
  });
  return messages;
}

// The second return catches what the first correction missed; a third answer goes out as it is.
const ANSWER_RETURNS_LIMIT = 2;

/** How often this turn's final answer went back to the model; a restart counts from zero again. */
interface AnswerCheckState {
  timesReturned: number;
}

async function callModel(runtime: TurnRuntime, input: {
  readonly answerCheck: AnswerCheckState;
  readonly frame: StepFrame;
  readonly messages: readonly ModelMessage[];
  readonly outagePatience: ModelOutagePatience;
  readonly parent: SessionParent | undefined;
  readonly selection: StepModelSelection;
  readonly signal: AbortSignal;
  readonly stepIndex: number;
  readonly turn: TurnRecord;
}): Promise<StepModelResponse> {
  const { selection, stepIndex, turn } = input;
  const progress = runtime.observer.stepTextProgress?.bind(runtime.observer);
  // While an approval waits, other turns of the session answer without tools.
  const toolChoice = await sessionAwaitsApproval(runtime.database, turn.sessionId) ? "none" : undefined;
  // A structured answer is a value for the caller, never text a channel delivers.
  const checkAnswer = turn.input.outputSchema === undefined
    ? async (text: string) => {
      const { timesReturned } = input.answerCheck;
      if (timesReturned >= ANSWER_RETURNS_LIMIT) return undefined;
      const notice = await runtime.agent.checkFinalAnswer({ channel: turn.channel, session: sessionOf(turn, input.parent), text, timesReturned });
      if (notice !== undefined) input.answerCheck.timesReturned += 1;
      return notice;
    }
    : undefined;
  try {
    return await runtime.callModel({
      abortSignal: input.signal,
      ...(checkAnswer === undefined ? {} : { checkAnswer }),
      inactivity: MODEL_INACTIVITY_TIMEOUT,
      messages: input.messages,
      model: selection.model,
      ...(progress === undefined ? {} : { onTextDelta: (textSoFar: string) => progress({ stepIndex, textSoFar, turn }) }),
      outagePatience: input.outagePatience,
      providerOptions: selection.providerOptions,
      system: input.frame.system,
      toolChoice,
      tools: input.frame.tools,
    });
  } catch (error) {
    throw modelCallFailure(error);
  }
}

function inputTokens(usage: unknown): number | undefined {
  const value = (usage as { inputTokens?: unknown } | undefined)?.inputTokens;
  return typeof value === "number" ? value : undefined;
}

/** Runs one step; returns the outcome when the turn ends or parks, `null` to continue. */
async function runStep(
  runtime: TurnRuntime, turn: TurnRecord, parent: SessionParent | undefined, signal: AbortSignal,
  answerCheck: AnswerCheckState,
): Promise<TurnOutcome | null> {
  const stepIndex = turn.nextStepIndex;
  const prepared = requirePrepared(turn);
  const history = await loadSessionHistory(runtime.database, turn.sessionId);
  let turnInput = turn.historyStarted ? [] : turnInputMessages({ ...turn.input, userInstructions: prepared.userInstructions });
  let messages = [...history.messages, ...turnInput];
  const tools = await stepTools(runtime, turn, messages);
  let recorded = await loadStep(runtime.database, turn.id, stepIndex);
  if (recorded === null) {
    if (stepIndex >= runtime.agent.maxModelSteps) throw stepLimitExceeded();
    const selection = runtime.agent.selectModel({ sessionId: turn.sessionId, stepIndex });
    const frame = stepFrame(runtime.agent, turn, tools);
    const measurement = { counters: history.compaction, frameTokens: await estimateFrameTokens(frame.system, frame.tools) };
    const outagePatience = runtime.agent.modelOutagePatience({ session: sessionOf(turn, parent) });
    const compacted = await compactIfNeeded(runtime, { history, measurement, messages, outagePatience, selection, signal, turn });
    if (compacted !== null) {
      messages = compacted;
      turnInput = [];
    }
    await runtime.agent.stepStarted({ channel: turn.channel, session: sessionOf(turn, parent) });
    const response = await callModel(runtime, { answerCheck, frame, messages, outagePatience, parent, selection, signal, stepIndex, turn });
    const calls = await planStepCalls({
      contextFor: toolContexts(runtime, turn, parent, signal, messages), toolCalls: response.toolCalls, tools,
    });
    await inJournalTransaction(runtime.database, async (client) => {
      await recordStep(client, {
        calls, finishReason: response.finishReason, response: response.messages, stepIndex, turnId: turn.id, usage: response.usage,
      });
      const tokens = inputTokens(response.usage);
      if (tokens !== undefined) {
        await saveCompactionCounters(client, {
          counters: { inputTokens: tokens, promptMessageCount: messages.length }, sessionId: turn.sessionId,
        });
      }
    });
    recorded = {
      calls: calls.map((call) => ({ ...call, stepIndex })),
      step: { completed: false, finishReason: response.finishReason, response: response.messages, stepIndex, textEmitted: false },
    };
  }
  const { step } = recorded;
  // A cancellation that landed after the model's answer still keeps it from going out.
  if (signal.aborted) throw new TurnCancelledError();
  if (!step.textEmitted) {
    for (const event of stepTextEvents(step.response, step.finishReason)) {
      await runtime.observer.stepText({ ...event, stepIndex, turn });
    }
    await markStepTextEmitted(runtime.database, turn.id, stepIndex);
  }

  const structured = structuredOutput(turn, step.response);
  if (structured !== null) {
    const answer = JSON.stringify(structured.value);
    await inJournalTransaction(runtime.database, async (client) => {
      // The structured value is the turn's answer; the unexecuted call stays out of history.
      const messages: ModelMessage[] = [...turnInput, { role: "assistant", content: answer }];
      await appendSessionHistory(client, { messages, sessionId: turn.sessionId, turnId: turn.id });
      await completeStep(client, turn.id, stepIndex);
      await finishTurn(client, turn.id, { finalText: answer, status: "completed" });
    });
    return { status: "completed", text: answer };
  }
  if (recorded.calls.length === 0) {
    if (turn.input.outputSchema !== undefined) {
      // One reminder per child: each further step resends the child's whole context.
      if (messages.some((message) => message.role === "user" && message.content === OUTPUT_SCHEMA_REMINDER)) {
        throw outputSchemaNotFulfilled();
      }
      await inJournalTransaction(runtime.database, async (client) => {
        const stepMessages = stepHistoryMessages({ calls: [], response: step.response });
        const reminder: ModelMessage = { role: "user", content: OUTPUT_SCHEMA_REMINDER };
        await appendSessionHistory(client, { messages: [...turnInput, ...stepMessages, reminder], sessionId: turn.sessionId, turnId: turn.id });
        await completeStep(client, turn.id, stepIndex);
      });
      return null;
    }
    const text = assistantStepText(step.response);
    const silent = isEmptyDelivery({ finishReason: step.finishReason, text, toolCallCount: 0 });
    const finalText = silent ? null : text;
    await inJournalTransaction(runtime.database, async (client) => {
      const stepMessages = silent ? [] : stepHistoryMessages({ calls: [], response: step.response });
      await appendSessionHistory(client, { messages: [...turnInput, ...stepMessages], sessionId: turn.sessionId, turnId: turn.id });
      await completeStep(client, turn.id, stepIndex);
      await finishTurn(client, turn.id, { finalText, status: "completed" });
    });
    return { status: "completed", text: finalText };
  }

  const calls = await runCalls(runtime, { calls: recorded.calls, journalTurnId: turn.id, messages, parent, signal, stepIndex, tools, turn });
  const own = calls.flatMap((call) => call.state === "awaiting_input" && call.inputRequest !== null && call.inputRequest.kind !== "subagent"
    ? [call.inputRequest] : []);
  const proxied = calls.flatMap((call) => call.state === "awaiting_input" && call.inputRequest?.kind === "subagent"
    ? call.inputRequest.requests : []);
  const requests = [...own, ...proxied];
  if (requests.length > 0) {
    // A child's approvals are noted in the child's history; the parent only waits for its result.
    const note = renderPendingApprovalsNote(own);
    await inJournalTransaction(runtime.database, async (client) => {
      const parkedMessages: ModelMessage[] = note === undefined ? [] : [{ role: "user", content: note }];
      await appendSessionHistory(client, { messages: [...turnInput, ...parkedMessages], sessionId: turn.sessionId, turnId: turn.id });
      await parkTurn(client, turn.id);
    });
    try {
      await runtime.observer.inputRequested({ requests, stepIndex, turn });
    } catch (error) {
      if (signal.aborted) throw error;
      // An answer may have closed the parked turn meanwhile: then its continuation reports.
      const failed = await failParkedTurn(runtime.database, turn, error);
      if (failed === null) throw new ParkedTurnTakenOver(turn.id);
      return failed;
    }
    // The card is out: an unwritten mark only lets a crash recovery show it again (its buttons go to
    // the newest card), so the turn stays parked instead of failing under a shown card.
    await markInputPresented(runtime.database, turn.id).catch((error: unknown) => console.error(JSON.stringify({
      code: "AGENT_TURN_INPUT_MARK_FAILED", error: error instanceof Error ? error.message : String(error), turnId: turn.id })));
    return { requests, status: "waiting_input" };
  }
  await inJournalTransaction(runtime.database, async (client) => {
    const stepMessages = stepHistoryMessages({ calls: withOutputs(calls), response: step.response });
    await appendSessionHistory(client, { messages: [...turnInput, ...stepMessages], sessionId: turn.sessionId, turnId: turn.id });
    await completeStep(client, turn.id, stepIndex);
  });
  return null;
}

async function driveTurn(runtime: TurnRuntime, claimed: TurnRecord, signal: AbortSignal): Promise<TurnOutcome> {
  // Cancelled before it began: nothing is prepared, called or shown.
  if (signal.aborted) throw new TurnCancelledError();
  const parent = await sessionParent(runtime, claimed);
  let turn = await prepareTurn(runtime, claimed);
  if (turn.resumesTurnId !== null && !turn.historyStarted) turn = await settleParkedStep(runtime, turn, parent, signal);
  const answerCheck: AnswerCheckState = { timesReturned: 0 };
  for (;;) {
    const outcome = await runStep(runtime, turn, parent, signal, answerCheck);
    if (outcome !== null) return outcome;
    turn = await loadTurn(runtime.database, turn.id);
  }
}

/** Returns `busy` when another live process owns the turn or it is no longer running. */
export async function runTurn(
  runtime: TurnRuntime,
  turnId: string,
  options: { readonly abortSignal: AbortSignal },
): Promise<TurnOutcome | { readonly status: "busy" }> {
  const claimed = await claimTurn(runtime.database, turnId, runtime.runnerId);
  if (claimed === null) return { status: "busy" };
  let outcome: TurnOutcome;
  try {
    outcome = await driveTurn(runtime, claimed, options.abortSignal);
  } catch (error) {
    // The next turn has the session and reports; this one ends as that turn closed it.
    if (error instanceof ParkedTurnTakenOver) return await storedTurnOutcome(runtime.database, await loadTurn(runtime.database, claimed.id));
    outcome = await failTurn(runtime.database, claimed, error, options.abortSignal);
  }
  try {
    await runtime.observer.turnFinished({ outcome, turn: claimed });
  } finally {
    // A failing handler reaches the caller; only a process that died here leaves it for recovery.
    await markFinishObserved(runtime.database, claimed.id);
  }
  return outcome;
}
