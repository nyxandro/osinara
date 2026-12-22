/**
 * Running a step's tool calls.
 *
 * Constructs covered:
 * - A call whose write may have reached the database before the connection broke (`ROLLBACK` failed after
 *   `COMMIT` was sent) ends as `unknown`, with the text that tells the model to check before repeating (#539);
 *   an ordinary failure is a completed call with its error text, as before.
 * - A tool result and a subagent's answer reach the journal, and so the history, without their encoded
 *   data, and each omission is logged (#615).
 * - The application's notice about a call's input follows the result of a call that ran, whatever the kind of
 *   result, and is journaled with it; an unknown outcome and a subagent's answer get none, and a failing notice
 *   leaves the result as it is.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { AppError } from "../../lib/app-error.js";
import { wrapModelFacingTool } from "../../lib/model-facing-tool.js";
import { memoryToolState } from "../session/tool-state.test-fixtures.js";
import { defineTool, type ToolContext, type ToolDefinition } from "../tool.js";
import { executeStepCalls, STORAGE_OUTCOME_UNKNOWN_OUTPUT } from "./step-calls.js";
import { encodedDataNote } from "./tool-output-encoded-data.js";
import type { ToolCallRecord } from "./turn-types.js";

const CONTEXT = {
  abortSignal: new AbortController().signal,
  callId: "call-1",
  getSandbox: async () => { throw new Error("TEST_SANDBOX_UNUSED"); },
  loadSkill: async () => { throw new Error("TEST_SKILL_UNUSED"); },
  session: { auth: { current: null, initiator: null }, id: "wrun_01M3YNFXVX5WCP17ZVB8ZTMQAR", turn: { id: "turn_01M3YNFXVX5WCP17ZVB8ZTMQAS", sequence: 0 } },
  skills: [],
  state: memoryToolState().state,
  toolName: "remember",
} satisfies ToolContext;

const CALL: ToolCallRecord = {
  callId: "call-1", input: {}, inputRequest: null, inputResponse: null, output: null, position: 0, state: "planned", stepIndex: 0, toolName: "remember",
};

function tool(execute: ToolDefinition<Record<string, never>, unknown>["execute"]) {
  return defineTool({ description: "remember", inputSchema: z.object({}), execute } as ToolDefinition);
}

function journal() {
  return { markIntent: vi.fn(async () => undefined), park: vi.fn(async () => undefined), settle: vi.fn(async () => undefined) };
}

type InputNotice = Parameters<typeof executeStepCalls>[0]["inputNotice"];

async function run(execute: ToolDefinition<Record<string, never>, unknown>["execute"], inputNotice: InputNotice = () => undefined) {
  const calls = journal();
  const [result] = await executeStepCalls({
    calls: [CALL], contextFor: () => CONTEXT, delegateCall: vi.fn(), inputNotice, journal: calls, tools: { remember: tool(execute) },
  });
  return { calls, result: result! };
}

afterEach(() => vi.restoreAllMocks());

describe("step calls", () => {
  it("ends a call as unknown when the connection broke after its write may have been committed (#539)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const commitLost = new Error("Connection terminated unexpectedly");
    const rollbackFailed = new AggregateError([commitLost, new Error("Client has encountered a connection error")], "AGENT_DATABASE_ROLLBACK_FAILED", { cause: commitLost });
    // Tools wrap storage errors in their own; the outcome is unknown wherever it sits in the chain.
    for (const thrown of [rollbackFailed, new AppError("AGENT_MEMORY_WRITE_FAILED", "Не удалось сохранить", { cause: rollbackFailed })]) {
      const { calls, result } = await run(async () => { throw thrown; });
      expect(result).toMatchObject({ output: STORAGE_OUTCOME_UNKNOWN_OUTPUT, state: "unknown" });
      expect(calls.settle).toHaveBeenCalledWith("call-1", "unknown", STORAGE_OUTCOME_UNKNOWN_OUTPUT);
    }
  });

  it("keeps the unknown outcome through the application's model-facing wrapper (#539)", async () => {
    // Every application tool is wrapped (`wrapModelFacingTool`), and the wrapper rebuilds the error it reads.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const commitLost = new Error("Connection terminated unexpectedly");
    const rollbackFailed = new AggregateError([commitLost], "AGENT_DATABASE_ROLLBACK_FAILED", { cause: commitLost });
    const wrapped = wrapModelFacingTool("remember", tool(async () => {
      throw new AppError("AGENT_DATABASE_UNAVAILABLE", "Соединение с базой данных прервано", { cause: rollbackFailed });
    }));
    const calls = journal();
    const [result] = await executeStepCalls({
      calls: [CALL], contextFor: () => CONTEXT, delegateCall: vi.fn(), inputNotice: () => undefined, journal: calls, tools: { remember: wrapped },
    });
    expect(result).toMatchObject({ output: STORAGE_OUTCOME_UNKNOWN_OUTPUT, state: "unknown" });
  });

  it("keeps an ordinary failure a completed call with its error text", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { calls, result } = await run(async () => { throw new AppError("AGENT_PROBE_FAILED", "Не получилось"); });
    expect(result).toMatchObject({ output: { type: "error-text", value: "AppError: AGENT_PROBE_FAILED: Не получилось" }, state: "completed" });
    expect(calls.settle).toHaveBeenCalledWith("call-1", "completed", expect.anything());
  });

  it.each<[string, () => Promise<unknown>, unknown]>([
    ["text", async () => "Записано", { type: "text", value: "Записано\n\nзамечание" }],
    ["json", async () => ({ ok: true }), { type: "text", value: "{\"ok\":true}\n\nзамечание" }],
    ["error", async () => { throw new AppError("AGENT_PROBE_FAILED", "Нет"); }, { type: "error-text", value: "AppError: AGENT_PROBE_FAILED: Нет\n\nзамечание" }],
  ])("journals a %s result with the notice about the call's input after it", async (kind, execute, output) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const inputNotice = vi.fn(() => "замечание");
    const { calls, result } = await run(execute, inputNotice);
    expect(result).toMatchObject({ output, state: "completed" });
    expect(calls.settle).toHaveBeenCalledWith("call-1", "completed", output);
    expect(inputNotice).toHaveBeenCalledWith({ callId: "call-1", failed: kind === "error", input: {}, toolName: "remember" });
  });

  it("keeps the result when the notice fails: the call has already taken effect", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { calls } = await run(async () => "Записано", () => { throw new Error("сбой проверки"); });
    expect(calls.settle).toHaveBeenCalledWith("call-1", "completed", { type: "text", value: "Записано" });
    expect(JSON.parse(error.mock.calls[0]![0] as string)).toMatchObject({ callId: "call-1", code: "AGENT_TEXT_CHECK_FAILED", toolName: "remember" });
  });

  it("settles a tool result and a subagent's answer without their encoded data (#615)", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const encoded = Buffer.from(Array.from({ length: 6_000 }, (_, index) => (index * 7_919 + 13) % 256)).toString("base64url");
    const note = encodedDataNote(encoded.length);

    const { calls, result } = await run(async () => ({ body: encoded, id: "15bbefffa41775bf" }));
    expect(result).toMatchObject({ output: { type: "json", value: { body: note, id: "15bbefffa41775bf" } }, state: "completed" });
    expect(calls.settle).toHaveBeenCalledWith("call-1", "completed", { type: "json", value: { body: note, id: "15bbefffa41775bf" } });

    const delegated = journal();
    const [answer] = await executeStepCalls({
      calls: [{ ...CALL, toolName: "agent" }], contextFor: () => CONTEXT,
      delegateCall: vi.fn(async () => ({ kind: "output" as const, output: { type: "text" as const, value: `Нашёл: ${encoded}` } })),
      inputNotice: () => "агенту не показывается", journal: delegated, tools: { agent: { ...tool(async () => undefined), runtimeAction: "subagent" } as ToolDefinition },
    });
    expect(answer).toMatchObject({ output: { type: "text", value: `Нашёл: ${note}` }, state: "completed" });
    expect(delegated.settle).toHaveBeenCalledWith("call-1", "completed", { type: "text", value: `Нашёл: ${note}` });

    expect(info.mock.calls.map(([line]) => JSON.parse(line as string))).toEqual([
      { callId: "call-1", code: "AGENT_TOOL_OUTPUT_ENCODED_DATA_OMITTED", omittedCharacters: encoded.length, toolName: "remember" },
      { callId: "call-1", code: "AGENT_TOOL_OUTPUT_ENCODED_DATA_OMITTED", omittedCharacters: encoded.length, toolName: "agent" },
    ]);
  });
});
