/**
 * The tool calls of one model step: their first journal state, and their execution.
 *
 * Exports:
 * - `planStepCalls`: each call of a fresh model response becomes a journal record — a result
 *   already known (an input the schema refused, an unknown tool, a policy denial), an approval
 *   request for a person, or a plan to run it.
 * - `executeStepCalls`: runs the planned calls concurrently, writing the intent before each one;
 *   after a crash it reruns an interrupted call only when the tool is replay-safe, and a call whose
 *   tool is no longer granted does not run. An `agent` call runs as a child turn (`DelegateCall`).
 *   A result, a child's answer included, is journaled without its encoded data (#615). The application's
 *   notice about a call's input (`inputNotice`) follows the result of a call that ran.
 * - `UNKNOWN_OUTCOME_OUTPUT`: what the model reads about a call whose outcome is unknown.
 * - `STORAGE_OUTCOME_UNKNOWN_OUTPUT`: the same for a call whose write may have been committed before the
 *   storage connection broke (#539).
 *
 * The runtime runs the tools after the model call and journals every transition, so a restart
 * neither repeats a finished call nor guesses about an interrupted one.
 * Contains code adapted from eve 0.40.0 (Apache-2.0); see THIRD_PARTY_NOTICES.md.
 */
import { approvalRequest, deniedOutput } from "../hitl/input-requests.js";
import type { ToolContext, ToolDefinition } from "../tool.js";
import type { StepToolCall } from "./model-call.js";
import { decideToolApproval, executeToolCall, resolveToolCallInput, ToolOutcomeUnknownError, type ToolResultOutput } from "./tool-calls.js";
import { logRejectedToolCall, rejectedToolCall } from "./tool-input-errors.js";
import { omitEncodedData } from "./tool-output-encoded-data.js";
import type { SubagentInputRequest, ToolCallRecord } from "./turn-types.js";

export type PlannedCall = Omit<ToolCallRecord, "stepIndex">;
type AnyToolDefinition = ToolDefinition<any, any>;

export const UNKNOWN_OUTCOME_OUTPUT: ToolResultOutput = {
  type: "error-text",
  value: "AGENT_TOOL_OUTCOME_UNKNOWN: This tool call was interrupted by a restart and may or may not have taken effect. It was not repeated. Check the actual state before trying again, and tell the user if it matters.",
};

export const STORAGE_OUTCOME_UNKNOWN_OUTPUT: ToolResultOutput = {
  type: "error-text",
  value: "AGENT_TOOL_OUTCOME_UNKNOWN: The connection to storage broke while this call was saving, so the change may or may not have been saved. It was not repeated. Check the actual state before trying again, and tell the user if it matters.",
};

/** The journal holds what the model reads, and the history is built from it: base64 never enters it. */
function withoutEncodedData(call: { readonly callId: string; readonly toolName: string }, output: ToolResultOutput): ToolResultOutput {
  const result = omitEncodedData(output);
  if (result.omittedCharacters > 0) {
    console.info(JSON.stringify({
      callId: call.callId, code: "AGENT_TOOL_OUTPUT_ENCODED_DATA_OMITTED", omittedCharacters: result.omittedCharacters, toolName: call.toolName,
    }));
  }
  return result.output;
}

function appended(output: ToolResultOutput, notice: string): ToolResultOutput {
  switch (output.type) {
    case "content": return { ...output, value: [...output.value, { text: notice, type: "text" }] };
    case "text": case "error-text": return { ...output, value: `${output.value}\n\n${notice}` };
    case "json": return { type: "text", value: `${JSON.stringify(output.value)}\n\n${notice}` };
    default: return output;
  }
}

type InputNotice = (call: {
  readonly callId: string; readonly failed: boolean; readonly input: unknown; readonly toolName: string;
}) => string | undefined;

/** The call has taken effect already: a failing notice must not leave its result unrecorded. */
function withInputNotice(call: ToolCallRecord, output: ToolResultOutput, inputNotice: InputNotice): ToolResultOutput {
  try {
    const notice = inputNotice({ callId: call.callId, failed: output.type === "error-text", input: call.input, toolName: call.toolName });
    return notice === undefined ? output : appended(output, notice);
  } catch (error) {
    console.error(JSON.stringify({
      callId: call.callId, code: "AGENT_TEXT_CHECK_FAILED", error: error instanceof Error ? error.message : String(error),
      surface: "tool", toolName: call.toolName,
    }));
    return output;
  }
}

function unavailableOutput(toolName: string): ToolResultOutput {
  return {
    type: "error-text",
    value: `AGENT_TOOL_UNAVAILABLE: The tool "${toolName}" is no longer available in this conversation, so the call did not run.`,
  };
}

export async function planStepCalls(input: {
  readonly contextFor: (call: { readonly callId: string; readonly toolName: string }) => ToolContext;
  readonly toolCalls: readonly StepToolCall[];
  readonly tools: Readonly<Record<string, AnyToolDefinition>>;
}): Promise<PlannedCall[]> {
  const planned: PlannedCall[] = [];
  for (const [position, call] of input.toolCalls.entries()) {
    const base = { callId: call.toolCallId, inputRequest: null, inputResponse: null, position, toolName: call.toolName };
    if (call.refused !== undefined) {
      // AI SDK refused it before any tool could run; the journal keeps what the model sent.
      const rejected = rejectedToolCall({ error: call.refused.error, input: call.input, toolName: call.toolName });
      const { session } = input.contextFor(base);
      logRejectedToolCall({ callId: call.toolCallId, metrics: rejected.metrics, sessionId: session.id, toolName: call.toolName, turnId: session.turn.id });
      planned.push({ ...base, input: rejected.input, output: rejected.output, state: "completed" });
      continue;
    }
    const parsed = resolveToolCallInput(call);
    if ("error" in parsed) {
      planned.push({ ...base, input: {}, output: { type: "error-text", value: parsed.error }, state: "completed" });
      continue;
    }
    const definition = input.tools[call.toolName];
    if (definition === undefined) {
      throw new Error(`AGENT_TURN_TOOL_MISSING: tool "${call.toolName}" of call ${call.toolCallId} is not in the step's tool set`);
    }
    const decision = await decideToolApproval(definition, parsed.input, input.contextFor(base));
    if (decision.kind === "ask") {
      const parked = { callId: call.toolCallId, input: parsed.input, toolName: call.toolName };
      planned.push({ ...base, input: parsed.input, inputRequest: approvalRequest(parked), output: null, state: "awaiting_input" });
    } else if (decision.kind === "deny") {
      planned.push({ ...base, input: parsed.input, output: deniedOutput(decision.reason), state: "completed" });
    } else {
      planned.push({ ...base, input: parsed.input, output: null, state: "planned" });
    }
  }
  return planned;
}

export interface CallJournal {
  markIntent(callId: string): Promise<void>;
  /** An `agent` call waits for its child, which waits for a person. */
  park(callId: string, request: SubagentInputRequest): Promise<void>;
  settle(callId: string, state: "completed" | "unknown", output: ToolResultOutput): Promise<void>;
}

/** Runs an `agent` call as a child turn: its result, or the child's requests when it waits. */
export type DelegateCall = (call: ToolCallRecord) => Promise<
  | { readonly kind: "output"; readonly output: ToolResultOutput }
  | { readonly kind: "waiting"; readonly request: SubagentInputRequest }
>;

/** Returns every call of the step with its state after this run. */
async function delegate(input: { readonly call: ToolCallRecord; readonly delegateCall: DelegateCall; readonly journal: CallJournal }): Promise<ToolCallRecord> {
  const { call, journal } = input;
  if (call.state === "planned") await journal.markIntent(call.callId);
  const result = await input.delegateCall(call);
  if (result.kind === "waiting") {
    await journal.park(call.callId, result.request);
    return { ...call, inputRequest: result.request, output: null, state: "awaiting_input" };
  }
  const output = withoutEncodedData(call, result.output);
  await journal.settle(call.callId, "completed", output);
  return { ...call, output, state: "completed" };
}

export async function executeStepCalls(input: {
  readonly calls: readonly ToolCallRecord[];
  readonly contextFor: (call: { readonly callId: string; readonly toolName: string }) => ToolContext;
  readonly delegateCall: DelegateCall;
  readonly inputNotice: InputNotice;
  readonly journal: CallJournal;
  readonly tools: Readonly<Record<string, AnyToolDefinition>>;
}): Promise<ToolCallRecord[]> {
  const settled = await Promise.allSettled(input.calls.map(async (call): Promise<ToolCallRecord> => {
    if (call.state !== "planned" && call.state !== "intent") return call;
    const definition = input.tools[call.toolName];
    // The child is found by this call, so a repeated delegation waits for the same child.
    if (definition?.runtimeAction === "subagent") return await delegate({ call, delegateCall: input.delegateCall, journal: input.journal });
    if (call.state === "intent" && definition?.replaySafe !== true) {
      await input.journal.settle(call.callId, "unknown", UNKNOWN_OUTCOME_OUTPUT);
      return { ...call, output: UNKNOWN_OUTCOME_OUTPUT, state: "unknown" };
    }
    if (definition === undefined) {
      // A continuation runs with the tools granted now; a revoked tool must not run on an old approval.
      const output = unavailableOutput(call.toolName);
      await input.journal.settle(call.callId, "completed", output);
      return { ...call, output, state: "completed" };
    }
    if (call.state === "planned") await input.journal.markIntent(call.callId);
    let output: ToolResultOutput;
    try {
      const result = withoutEncodedData(call, await executeToolCall(definition, call.input, input.contextFor(call)));
      output = withInputNotice(call, result, input.inputNotice);
    } catch (error) {
      if (!(error instanceof ToolOutcomeUnknownError)) throw error;
      await input.journal.settle(call.callId, "unknown", STORAGE_OUTCOME_UNKNOWN_OUTPUT);
      return { ...call, output: STORAGE_OUTCOME_UNKNOWN_OUTPUT, state: "unknown" };
    }
    await input.journal.settle(call.callId, "completed", output);
    return { ...call, output, state: "completed" };
  }));
  const failure = settled.find((result) => result.status === "rejected");
  if (failure !== undefined) throw (failure as PromiseRejectedResult).reason;
  return settled.map((result) => (result as PromiseFulfilledResult<ToolCallRecord>).value);
}
