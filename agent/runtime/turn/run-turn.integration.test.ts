import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { APICallError, InvalidToolInputError, RetryError, simulateReadableStream, TypeValidationError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { AppError } from "../../lib/app-error.js";
import { closeDatabase, database } from "../../lib/database.js";
import { loadSessionHistory } from "../history/history-repository.js";
import { defineTool } from "../tool.js";
import { loadSkill } from "../tools/load-skill.js";
import { estimateTokens } from "./compaction-estimate.js";
import { loadStep, loadTurn } from "./journal-repository.js";
import { callStepModel } from "./model-call.js";
import { EmptyModelResponseError } from "./model-errors.js";
import { runTurn, type TurnRuntime } from "./run-turn.js";
import { failTurn } from "./turn-failure.js";
import {
  newTestSession, recordingObserver, reply, scriptedModel, startMessageTurn, testAgent, testRuntime, toolCalls,
} from "./turn.integration-fixtures.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
if (enabled && !new URL(process.env.DATABASE_URL!).pathname.endsWith("_test")) throw new Error("AGENT_TEST_DATABASE_UNSAFE");

const RUN = { abortSignal: new AbortController().signal };

function noteTool(execute: (input: { text: string }) => Promise<unknown> | unknown = ({ text }) => `noted:${text}`, extra = {}) {
  return defineTool({ description: "Записать заметку", inputSchema: z.object({ text: z.string() }), execute, ...extra });
}

async function history(sessionId: string) {
  return (await loadSessionHistory(database(), sessionId)).messages;
}

// A sandbox that records skill syncs and how often the turn opened it.
function skillSandbox() {
  const syncs: Array<{ keep: string[] | null; packages: Array<{ files: string[]; name: string }> }> = [];
  const sandbox = {
    async syncSkills(packages: ReadonlyArray<{ files: ReadonlyArray<{ relativePath: string }>; name: string }>, keep: readonly string[] | null) {
      syncs.push({ keep: keep === null ? null : [...keep], packages: packages.map((pkg) => ({ files: pkg.files.map((file) => file.relativePath), name: pkg.name })) });
    },
  } as never;
  const opened = vi.fn(async () => sandbox);
  return { opened, sandbox, syncs };
}

// A process that dies mid-turn: the promise never settles and the turn keeps its runner.
const never = <T>() => new Promise<T>(() => {});

async function releaseRunner(turnId: string) {
  await database().query("UPDATE agent_turns SET runner_id = NULL WHERE id = $1", [turnId]);
}

(enabled ? describe : describe.skip)("turn loop", () => {
  beforeEach(async () => { await database().query("TRUNCATE users, families CASCADE"); });
  afterAll(closeDatabase);

  it("answers a message and writes the exchange into history", async () => {
    const sessionId = await newTestSession([{ role: "user", content: "раньше" }, { role: "assistant", content: [{ type: "text", text: "давно" }] }]);
    const model = scriptedModel(reply("привет!"));
    const { events, observer } = recordingObserver();
    const turn = await startMessageTurn(sessionId, "привет", ["<telegram_context>…</telegram_context>"]);

    const outcome = await runTurn(testRuntime({ agent: testAgent({}), callModel: model.callModel, observer }), turn.id, RUN);

    expect(outcome).toEqual({ status: "completed", text: "привет!" });
    expect(model.requests[0]).toMatchObject({
      messages: [
        { role: "user", content: "раньше" },
        { role: "assistant", content: [{ type: "text", text: "давно" }] },
        { role: "user", content: "<telegram_context>…</telegram_context>" },
        { role: "user", content: "привет" },
      ],
      providerOptions: { neuraldeep: { user: sessionId } },
      system: "Instructions (instructions)\nправила",
    });
    expect((await history(sessionId)).slice(2)).toEqual([
      { role: "user", content: "<telegram_context>…</telegram_context>" },
      { role: "user", content: "привет" },
      { role: "assistant", content: [{ type: "text", text: "привет!" }] },
    ]);
    expect(events.map((event) => event.kind)).toEqual(["turnStarted", "stepText", "turnFinished"]);
    expect(events[1]).toMatchObject({ finishReason: "stop", message: "привет!", stepIndex: 0 });
    expect(await loadTurn(database(), turn.id)).toMatchObject({ finalText: "привет!", runnerId: null, status: "completed" });
  });

  it("tells the application before every model call which turn is about to call the model", async () => {
    const sessionId = await newTestSession();
    const started: Array<{ session: string; turn: string }> = [];
    const echo = defineTool({ description: "echo", inputSchema: z.object({}), async execute() { return "ok"; } });
    let calls = 0;
    const agent = testAgent({ echo }, {
      stepStarted: async (ctx) => { started.push({ session: ctx.session.id, turn: ctx.session.turn.id }); },
    });
    const turn = await startMessageTurn(sessionId, "привет");

    await runTurn(testRuntime({
      agent,
      callModel: async () => (calls += 1) === 1 ? toolCalls([{ id: "call-1", input: {}, name: "echo" }]) : reply("Готово."),
      observer: recordingObserver().observer,
    }), turn.id, RUN);

    expect(started).toEqual([{ session: sessionId, turn: turn.id }, { session: sessionId, turn: turn.id }]);
  });

  it("lets the application check a final answer with the turn it belongs to", async () => {
    const sessionId = await newTestSession();
    const checkFinalAnswer = vi.fn(async () => "notice");
    const turn = await startMessageTurn(sessionId, "привет");
    let notice: string | undefined;

    await runTurn(testRuntime({
      agent: testAgent({}, { checkFinalAnswer }),
      callModel: async (call) => {
        notice = await call.checkAnswer?.("Вот: ![](/workspace/personal/a.jpg)");
        return reply("Готово.");
      },
      observer: recordingObserver().observer,
    }), turn.id, RUN);

    expect(notice).toBe("notice");
    expect(checkFinalAnswer).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ id: sessionId, turn: expect.objectContaining({ id: turn.id }) }),
      text: "Вот: ![](/workspace/personal/a.jpg)",
    }));
  });

  it("sends a final answer back to the model at most twice per turn, tool calls in between included", async () => {
    const sessionId = await newTestSession();
    const echo = defineTool({ description: "echo", inputSchema: z.object({}), async execute() { return "ok"; } });
    const checkFinalAnswer = vi.fn(async ({ timesReturned }: { readonly timesReturned: number }) => `returned ${timesReturned} times before`);
    const turn = await startMessageTurn(sessionId, "пришли картинку");
    const checks: Array<string | undefined> = [];
    let calls = 0;

    await runTurn(testRuntime({
      agent: testAgent({ echo }, { checkFinalAnswer }),
      callModel: async (call) => {
        calls += 1;
        checks.push(await call.checkAnswer!("![](https://example.com/a.jpg)"));
        if (calls === 1) return toolCalls([{ id: "call-1", input: {}, name: "echo" }]);
        checks.push(await call.checkAnswer!("![](https://example.com/a.jpg)"));
        return reply("Готово.");
      },
      observer: recordingObserver().observer,
    }), turn.id, RUN);

    // The third answer goes out as it is: the check is not even asked.
    expect(checks).toEqual(["returned 0 times before", "returned 1 times before", undefined]);
    expect(checkFinalAnswer).toHaveBeenCalledTimes(2);
  });

  it("goes on from the same step once the model is back, without running the earlier tools again", async () => {
    const sessionId = await newTestSession();
    const turn = await startMessageTurn(sessionId, "собери дайджест");
    const sent = vi.fn(({ text }: { text: string }) => `sent:${text}`);
    let clock = 0;
    const timing = { now: () => clock, random: () => 0, sleep: async (milliseconds: number) => { clock += milliseconds; } };
    const refusal = new RetryError({ message: "Failed after 3 attempts", reason: "maxRetriesExceeded", errors: [
      new APICallError({ isRetryable: true, message: "unavailable", requestBodyValues: {}, statusCode: 503, url: "u" }),
    ] });
    let calls = 0;
    const provider = new MockLanguageModelV4({
      doStream: async () => {
        calls += 1;
        if (calls > 1 && clock < 30 * 60_000) throw refusal;
        const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 2, text: 2, reasoning: 0 } };
        return { stream: simulateReadableStream<LanguageModelV4StreamPart>({ chunks: calls === 1
          ? [{ type: "stream-start", warnings: [] }, { type: "tool-call", toolCallId: "call-1", toolName: "note", input: '{"text":"письмо"}' },
            { type: "finish", finishReason: { raw: undefined, unified: "tool-calls" }, usage }]
          : [{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Дайджест" },
            { type: "text-end", id: "t" }, { type: "finish", finishReason: { raw: undefined, unified: "stop" }, usage }] }) };
      },
    });
    const agent = testAgent({ note: noteTool(sent) }, {
      modelOutagePatience: () => ({ outlastsBrokenAnswers: true, pausesMs: [10_000, 5 * 60_000], until: () => 60 * 60_000 }),
      selectModel: () => ({ contextWindowTokens: 200_000, model: provider, providerOptions: undefined }),
    });
    const { observer } = recordingObserver();

    const outcome = await runTurn(testRuntime({ agent, callModel: (input) => callStepModel(input, timing), observer }), turn.id, RUN);

    expect(outcome).toEqual({ status: "completed", text: "Дайджест" });
    expect(clock).toBeGreaterThanOrEqual(30 * 60_000);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("runs the step's tools once, concurrently, and continues with their results", async () => {
    const sessionId = await newTestSession();
    const executed: string[] = [];
    let release!: () => void;
    const both = new Promise<void>((done) => { release = done; });
    const note = noteTool(async ({ text }) => {
      executed.push(text);
      if (executed.length === 2) release();
      await both;
      return `noted:${text}`;
    });
    const model = scriptedModel(
      toolCalls([{ id: "call-1", input: { text: "a" }, name: "note" }, { id: "call-2", input: { text: "b" }, name: "note" }], "Сейчас запишу."),
      reply("Записал обе."),
    );
    const { events, observer } = recordingObserver();
    const turn = await startMessageTurn(sessionId, "запиши");

    const outcome = await runTurn(testRuntime({ agent: testAgent({ note }), callModel: model.callModel, observer }), turn.id, RUN);

    expect(outcome).toEqual({ status: "completed", text: "Записал обе." });
    expect(executed.sort()).toEqual(["a", "b"]);
    expect(model.requests[1]!.messages.slice(-2)).toEqual([
      { role: "assistant", content: [
        { type: "text", text: "Сейчас запишу." },
        { type: "tool-call", toolCallId: "call-1", toolName: "note", input: { text: "a" } },
        { type: "tool-call", toolCallId: "call-2", toolName: "note", input: { text: "b" } },
      ] },
      { role: "tool", content: [
        { type: "tool-result", toolCallId: "call-1", toolName: "note", output: { type: "text", value: "noted:a" } },
        { type: "tool-result", toolCallId: "call-2", toolName: "note", output: { type: "text", value: "noted:b" } },
      ] },
    ]);
    expect(events.filter((event) => event.kind === "stepText")).toMatchObject([
      { finishReason: "tool-calls", message: "Сейчас запишу.", stepIndex: 0 },
      { finishReason: "stop", message: "Записал обе.", stepIndex: 1 },
    ]);
    expect(events).toContainEqual({ calls: ["call-1", "call-2"], kind: "toolsStarted", turnId: turn.id });
    expect(await history(sessionId)).toHaveLength(4);
  });

  it("shows the model a broken tool input as the reference error", async () => {
    const sessionId = await newTestSession();
    const model = scriptedModel(
      { ...toolCalls([{ id: "call-1", input: {}, name: "note" }]), toolCalls: [{ input: "[1]", toolCallId: "call-1", toolName: "note" }] },
      reply("ок"),
    );
    const turn = await startMessageTurn(sessionId, "запиши");

    await runTurn(testRuntime({ agent: testAgent({ note: noteTool() }), callModel: model.callModel, observer: recordingObserver().observer }), turn.id, RUN);

    expect(model.requests[1]!.messages.at(-1)).toEqual({ role: "tool", content: [{
      type: "tool-result", toolCallId: "call-1", toolName: "note",
      output: { type: "error-text", value: 'Failed to parse tool-call arguments for "note" (call-1): Expected a JSON-serializable object.' },
    }] });
  });

  it("answers a call its schema refused in the common error format, journals what the model sent and counts it", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const sessionId = await newTestSession();
    const sent = { text: 7 };
    const refusal = new InvalidToolInputError({
      cause: new TypeValidationError({ cause: z.object({ text: z.string() }).safeParse(sent).error, value: sent }),
      toolInput: JSON.stringify(sent),
      toolName: "note",
    });
    const model = scriptedModel(
      { ...toolCalls([{ id: "call-1", input: sent, name: "note" }]), toolCalls: [{ input: sent, refused: { error: refusal }, toolCallId: "call-1", toolName: "note" }] },
      reply("ок"),
    );
    const execute = vi.fn(() => "noted");
    const turn = await startMessageTurn(sessionId, "запиши");

    await runTurn(testRuntime({ agent: testAgent({ note: noteTool(execute) }), callModel: model.callModel, observer: recordingObserver().observer }), turn.id, RUN);

    expect(execute).not.toHaveBeenCalled();
    const output = (model.requests[1]!.messages.at(-1) as { content: Array<{ output: { value: string } }> }).content[0]!.output;
    expect(output.value).toMatch(/^ModelFacingError: AGENT_TOOL_INPUT_INVALID: \{/u);
    expect(JSON.parse(output.value.slice(output.value.indexOf("{")))).toMatchObject({ field: "text", retryable: true, sideEffectStatus: "not_started" });
    const journal = await database().query("SELECT input, state FROM agent_tool_calls WHERE call_id = 'call-1'");
    expect(journal.rows).toEqual([{ input: sent, state: "completed" }]);
    const metrics = info.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("AGENT_TOOL_CALL_METRICS"));
    expect(metrics.map((line) => JSON.parse(line))).toMatchObject([{ callId: "call-1", errorCode: "AGENT_TOOL_INPUT_INVALID", outcome: "failed", toolName: "note", turnId: turn.id }]);
    info.mockRestore();
  });

  it("does not ask the model again for a step recorded before a crash", async () => {
    const sessionId = await newTestSession();
    const note = vi.fn(async ({ text }: { text: string }) => `noted:${text}`);
    const first = scriptedModel(toolCalls([{ id: "call-1", input: { text: "a" }, name: "note" }]), () => never());
    const turn = await startMessageTurn(sessionId, "запиши");
    void runTurn(testRuntime({ agent: testAgent({ note: noteTool(note) }), callModel: first.callModel, observer: recordingObserver().observer }), turn.id, RUN);
    await vi.waitFor(() => expect(first.requests).toHaveLength(2));
    await releaseRunner(turn.id);

    const second = scriptedModel(reply("готово"));
    const stepStarted = vi.fn(async () => {});
    const outcome = await runTurn(testRuntime({
      agent: testAgent({ note: noteTool(note) }, { stepStarted }), callModel: second.callModel, observer: recordingObserver().observer, runnerId: "runner-b",
    }), turn.id, RUN);

    expect(outcome).toEqual({ status: "completed", text: "готово" });
    expect(note).toHaveBeenCalledTimes(1);
    expect(second.requests).toHaveLength(1);
    // Only the new model call of the recovered turn starts a step; the recorded one is not redone.
    expect(stepStarted).toHaveBeenCalledTimes(1);
    expect(second.requests[0]!.messages).toHaveLength(3);
  });

  it("reports an interrupted action as an unknown outcome instead of repeating it", async () => {
    const sessionId = await newTestSession();
    const send = vi.fn(() => never<string>());
    const turn = await startMessageTurn(sessionId, "отправь");
    const first = scriptedModel(toolCalls([{ id: "call-1", input: { text: "письмо" }, name: "send" }]));
    void runTurn(testRuntime({ agent: testAgent({ send: noteTool(send) }), callModel: first.callModel, observer: recordingObserver().observer }), turn.id, RUN);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await releaseRunner(turn.id);

    const second = scriptedModel(reply("Не знаю, ушло ли письмо."));
    await runTurn(testRuntime({
      agent: testAgent({ send: noteTool(send) }), callModel: second.callModel, observer: recordingObserver().observer, runnerId: "runner-b",
    }), turn.id, RUN);

    expect(send).toHaveBeenCalledTimes(1);
    expect(second.requests[0]!.messages.at(-1)).toMatchObject({ role: "tool", content: [{
      output: { type: "error-text", value: expect.stringMatching(/^AGENT_TOOL_OUTCOME_UNKNOWN: /) }, toolCallId: "call-1",
    }] });
  });

  it("repeats an interrupted replay-safe call after a crash", async () => {
    const sessionId = await newTestSession();
    let runs = 0;
    const read = noteTool(async ({ text }) => { runs += 1; return runs === 1 ? never() : `read:${text}`; }, { replaySafe: true });
    const turn = await startMessageTurn(sessionId, "прочитай");
    void runTurn(testRuntime({
      agent: testAgent({ read }), callModel: scriptedModel(toolCalls([{ id: "call-1", input: { text: "x" }, name: "read" }])).callModel,
      observer: recordingObserver().observer,
    }), turn.id, RUN);
    await vi.waitFor(() => expect(runs).toBe(1));
    await releaseRunner(turn.id);

    const second = scriptedModel(reply("прочитал"));
    await runTurn(testRuntime({ agent: testAgent({ read }), callModel: second.callModel, observer: recordingObserver().observer, runnerId: "runner-b" }), turn.id, RUN);

    expect(runs).toBe(2);
    expect(second.requests[0]!.messages.at(-1)).toMatchObject({ content: [{ output: { type: "text", value: "read:x" } }] });
  });

  it("does not take a turn another live process is running", async () => {
    const sessionId = await newTestSession();
    const turn = await startMessageTurn(sessionId, "привет");
    void runTurn(testRuntime({ agent: testAgent({}), callModel: () => never(), observer: recordingObserver().observer }), turn.id, RUN);
    await vi.waitFor(async () => expect((await loadTurn(database(), turn.id)).runnerId).toBe("runner-a"));

    const outcome = await runTurn(testRuntime({
      agent: testAgent({}), callModel: scriptedModel(reply("x")).callModel, observer: recordingObserver().observer, runnerId: "runner-b",
    }), turn.id, RUN);

    expect(outcome).toEqual({ status: "busy" });
  });

  it("stops at the step limit with Osinara's code, without another model call", async () => {
    const sessionId = await newTestSession();
    const loop = toolCalls([{ id: "call-x", input: { text: "a" }, name: "note" }]);
    const model = scriptedModel(loop, { ...loop, toolCalls: [{ input: { text: "b" }, toolCallId: "call-y", toolName: "note" }],
      messages: [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "call-y", toolName: "note", input: { text: "b" } }] }] });
    const turn = await startMessageTurn(sessionId, "крутись");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const outcome = await runTurn(testRuntime({
      agent: testAgent({ note: noteTool() }, { maxModelSteps: 2 }), callModel: model.callModel, observer: recordingObserver().observer,
    }), turn.id, RUN);

    expect(outcome).toMatchObject({ code: "AGENT_TURN_MODEL_STEP_LIMIT_EXCEEDED", status: "failed" });
    expect(model.requests).toHaveLength(2);
    expect(await history(sessionId)).toHaveLength(5);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({ code: "AGENT_TURN_FAILED", errorCode: "AGENT_TURN_MODEL_STEP_LIMIT_EXCEEDED" });
    log.mockRestore();
  });

  it("fails an empty model answer with a coded error and keeps history as it was", async () => {
    const sessionId = await newTestSession();
    const turn = await startMessageTurn(sessionId, "привет");
    vi.spyOn(console, "error").mockImplementation(() => {});

    const outcome = await runTurn(testRuntime({
      agent: testAgent({}), callModel: async () => { throw new EmptyModelResponseError(); }, observer: recordingObserver().observer,
    }), turn.id, RUN);

    expect(outcome).toMatchObject({ code: "AGENT_MODEL_OUTPUT_INCOMPLETE", status: "failed" });
    expect(await history(sessionId)).toEqual([]);
    vi.restoreAllMocks();
  });

  it("delivers nothing for the empty-delivery marker and keeps the reply out of history", async () => {
    const sessionId = await newTestSession();
    const { events, observer } = recordingObserver();
    const turn = await startMessageTurn(sessionId, "что нового?");

    const outcome = await runTurn(testRuntime({ agent: testAgent({}), callModel: scriptedModel(reply("<empty-delivery/>")).callModel, observer }), turn.id, RUN);

    expect(outcome).toEqual({ status: "completed", text: null });
    expect(events.find((event) => event.kind === "stepText")).toMatchObject({ message: null });
    expect(await history(sessionId)).toEqual([{ role: "user", content: "что нового?" }]);
  });

  // A background task stopped mid-step is retold from its history by its summary turn (#561).
  it("cancels the turn and keeps in history the call its unfinished step had started", async () => {
    const sessionId = await newTestSession();
    const cancel = new AbortController();
    const slow = noteTool(async () => { cancel.abort(new Error("steered")); throw new Error("aborted"); });
    const turn = await startMessageTurn(sessionId, "делай");

    const outcome = await runTurn(testRuntime({
      agent: testAgent({ slow }), callModel: scriptedModel(toolCalls([{ id: "call-1", input: { text: "a" }, name: "slow" }])).callModel,
      observer: recordingObserver().observer,
    }), turn.id, { abortSignal: cancel.signal });

    expect(outcome).toEqual({ status: "cancelled" });
    expect(await history(sessionId)).toEqual([
      { role: "user", content: "делай" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "call-1", toolName: "slow", input: { text: "a" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "call-1", toolName: "slow",
        output: { type: "error-text", value: expect.stringMatching(/^AGENT_TOOL_OUTCOME_UNKNOWN: /u) } }] },
    ]);
    expect(await loadTurn(database(), turn.id)).toMatchObject({ status: "cancelled" });
  });

  // #561: a reminder created by a step that never finished was missing from history, and the next
  // turn, asked again, created a second one.
  it("keeps what a failed turn's unfinished step already did, so the next turn does not repeat it", async () => {
    const sessionId = await newTestSession();
    const hang = vi.fn(() => never<string>());
    const turn = await startMessageTurn(sessionId, "напомни и проверь почту");
    const model = scriptedModel(toolCalls([
      { id: "call-1", input: { text: "завтра в 9" }, name: "remind" }, { id: "call-2", input: { text: "inbox" }, name: "mail" },
    ]));
    void runTurn(testRuntime({
      agent: testAgent({ mail: noteTool(hang), remind: noteTool(({ text }) => `reminder set: ${text}`) }),
      callModel: model.callModel, observer: recordingObserver().observer,
    }), turn.id, RUN);
    await vi.waitFor(async () => expect((await loadStep(database(), turn.id, 0))?.calls.map((call) => call.state)).toEqual(["completed", "intent"]));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const outcome = await failTurn(database(), await loadTurn(database(), turn.id),
      new AppError("AGENT_TEST_TURN_FAILED", "Ход оборвался"), new AbortController().signal);

    log.mockRestore();
    expect(outcome).toMatchObject({ code: "AGENT_TEST_TURN_FAILED", status: "failed" });
    expect(await history(sessionId)).toEqual([
      { role: "user", content: "напомни и проверь почту" },
      { role: "assistant", content: [
        { type: "tool-call", toolCallId: "call-1", toolName: "remind", input: { text: "завтра в 9" } },
        { type: "tool-call", toolCallId: "call-2", toolName: "mail", input: { text: "inbox" } },
      ] },
      { role: "tool", content: [
        { type: "tool-result", toolCallId: "call-1", toolName: "remind", output: { type: "text", value: "reminder set: завтра в 9" } },
        { type: "tool-result", toolCallId: "call-2", toolName: "mail",
          output: { type: "error-text", value: expect.stringMatching(/^AGENT_TOOL_OUTCOME_UNKNOWN: /u) } },
      ] },
    ]);
  });

  it("writes nothing for a failed turn whose unfinished step ran no call", async () => {
    const sessionId = await newTestSession();
    const turn = await startMessageTurn(sessionId, "привет");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await failTurn(database(), turn, new AppError("AGENT_TEST_TURN_FAILED", "Ход оборвался"), new AbortController().signal);

    log.mockRestore();
    expect(await history(sessionId)).toEqual([]);
  });

  it("stops before the model when the turn cannot be prepared", async () => {
    const sessionId = await newTestSession();
    const model = scriptedModel(reply("x"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = { name: "retrieved-memory", resolve: () => { throw new Error("memory down"); } };
    const started = await startMessageTurn(sessionId, "привет");
    const turnStartFailure = await startMessageTurn(await newTestSession(), "привет");

    const byResolver = await runTurn(testRuntime({
      agent: testAgent({}, { instructionResolvers: [failing] }), callModel: model.callModel, observer: recordingObserver().observer,
    }), started.id, RUN);
    const byObserver = await runTurn(testRuntime({
      agent: testAgent({}), callModel: model.callModel,
      observer: recordingObserver({ turnStarted: async () => { throw new AppError("AGENT_MEMORY_SOURCE_BIND_FAILED", "Не удалось подготовить ход"); } }).observer,
    }), turnStartFailure.id, RUN);

    expect(byResolver).toMatchObject({ code: "AGENT_TURN_INSTRUCTIONS_FAILED", status: "failed" });
    expect(byObserver).toMatchObject({ code: "AGENT_MEMORY_SOURCE_BIND_FAILED", message: "Не удалось подготовить ход", status: "failed" });
    expect(model.requests).toHaveLength(0);
    vi.restoreAllMocks();
  });

  it("passes the turn's system blocks and skills to every step", async () => {
    const sessionId = await newTestSession();
    const model = scriptedModel(toolCalls([{ id: "call-1", input: { text: "a" }, name: "note" }]), reply("ok"));
    const resolve = vi.fn((_context: unknown) => ({ content: "<osinara_turn_memory>…</osinara_turn_memory>", role: "system" as const }));
    const agent = testAgent({ note: noteTool() }, {
      instructionResolvers: [{ name: "memory", resolve }, { name: "reactions", resolve: () => ({ content: "<reaction_set/>", role: "user" }) }],
      resolveSkills: async () => ({ digest: { description: "Сводка", markdown: "текст" } }),
    });
    const turn = await startMessageTurn(sessionId, "привет");
    const { opened } = skillSandbox();

    await runTurn({ ...testRuntime({ agent, callModel: model.callModel, observer: recordingObserver().observer }), sandbox: opened }, turn.id, RUN);

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve.mock.calls[0]![0]).toMatchObject({ messages: [{ role: "user", content: "привет" }], turnId: turn.id });
    for (const request of model.requests) {
      expect(request.system).toMatch(/^Instructions \(instructions\)\nправила\n\n<osinara_turn_memory>…<\/osinara_turn_memory>\n\nAvailable skills\n/);
      expect(request.system.endsWith("\n- digest: Сводка")).toBe(true);
    }
    expect((await history(sessionId)).slice(0, 2)).toEqual([{ role: "user", content: "<reaction_set/>" }, { role: "user", content: "привет" }]);
    // Listing skills needs no sandbox, and the note tool never asked for one.
    expect(opened).not.toHaveBeenCalled();
  });

  it("keeps the user block of a resolver that also returns a turn-only block, so the next turn sees it", async () => {
    const sessionId = await newTestSession();
    const seen: unknown[] = [];
    // Several lines, quotes and escaped markup: the history must give the block back verbatim.
    const card = '<profile_card shownAtTurn="1">\nзаметка "сервера"\n{"text":"\\u003c/profile_card\\u003e"}\n</profile_card>';
    const resolve = vi.fn((context: { messages: readonly unknown[] }) => {
      seen.push(context.messages);
      return [
        { content: "<osinara_turn_memory>…</osinara_turn_memory>", role: "system" as const },
        { content: card, role: "user" as const },
      ];
    });
    const agent = testAgent({}, { instructionResolvers: [{ name: "retrieved-memory", resolve }] });

    for (const message of ["привет", "ещё вопрос"]) {
      const turn = await startMessageTurn(sessionId, message);
      await runTurn(testRuntime({
        agent, callModel: scriptedModel(reply("ok")).callModel, observer: recordingObserver().observer,
      }), turn.id, RUN);
    }

    expect(seen[1]).toEqual(expect.arrayContaining([{ role: "user", content: card }]));
    expect(JSON.stringify(await history(sessionId))).not.toContain("osinara_turn_memory");
  });

  it("opens the sandbox only for a loaded skill's files, tidies the skill root, and writes that skill alone", async () => {
    const sessionId = await newTestSession();
    const { opened, syncs } = skillSandbox();
    const granted = {
      brief: { description: "Кратко", markdown: "Пиши кратко." },
      digest: { description: "Сводка", files: { "references/b.md": "b", "references/a.md": "a" }, markdown: "# digest" },
    };
    const agent = testAgent({ load_skill: loadSkill }, { resolveSkills: async () => granted });
    const run = async (...steps: Parameters<typeof scriptedModel>) => {
      const turn = await startMessageTurn(sessionId, "сделай");
      await runTurn({ ...testRuntime({ agent, callModel: scriptedModel(...steps).callModel, observer: recordingObserver().observer }), sandbox: opened }, turn.id, RUN);
    };

    await run(reply("ok"));
    await run(toolCalls([{ id: "call-brief", input: { skill: "brief" }, name: "load_skill" }]), reply("ok"));
    expect(opened).not.toHaveBeenCalled();

    await run(toolCalls([{ id: "call-digest", input: { skill: "digest" }, name: "load_skill" }]), reply("ok"));

    // Only skills with files keep a directory, so an instructions-only skill leaves no copy behind.
    expect(syncs).toEqual([
      { keep: ["digest"], packages: [] },
      { keep: ["digest"], packages: [{ files: ["SKILL.md", "references/a.md", "references/b.md"], name: "digest" }] },
    ]);
    expect(JSON.stringify(await history(sessionId)))
      .toContain("Skill files: `$HOME/.agents/skills/digest/` (references/a.md, references/b.md).");
  });

  it("compacts a long history before the step and keeps the turn input once", async () => {
    const long = Array.from({ length: 12 }, (_, index) => [
      { role: "user" as const, content: `вопрос ${index} ${"x".repeat(1_200)}` },
      { role: "assistant" as const, content: [{ type: "text" as const, text: `ответ ${index} ${"y".repeat(1_200)}` }] },
    ]).flat();
    const sessionId = await newTestSession(long);
    await database().query("UPDATE agent_session_state SET todo = $2::json WHERE session_id = $1",
      [sessionId, JSON.stringify({ items: [{ content: "доделать", priority: "high", status: "pending" }] })]);
    const summarize = vi.fn<TurnRuntime["summarize"]>(async () => "Сводка разговора");
    const model = scriptedModel(reply("Отвечаю."));
    const turn = await startMessageTurn(sessionId, "новый вопрос");

    await runTurn(testRuntime({
      agent: testAgent({}, { selectModel: () => ({ contextWindowTokens: 8_000, model: "test-model-unused", providerOptions: undefined }) }),
      callModel: model.callModel, observer: recordingObserver().observer, summarize,
    }), turn.id, RUN);

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(summarize.mock.calls[0]![0]).toMatchObject({ providerOptions: undefined });
    const sent = model.requests[0]!.messages;
    expect(sent.slice(0, 2)).toEqual([
      { role: "user", content: "Summary of our conversation so far:" },
      { role: "assistant", content: "Сводка разговора" },
    ]);
    expect(sent.filter((message) => message.content === "новый вопрос")).toHaveLength(1);
    expect(sent.at(-1)).toEqual({ role: "user", content: "[Your task list was preserved across context compaction]\n- [ ] [high] доделать" });
    const stored = await loadSessionHistory(database(), sessionId);
    expect(stored.generation).toBe(1);
    expect(stored.messages).toEqual([...sent, { role: "assistant", content: [{ type: "text", text: "Отвечаю." }] }]);
  });

  // Production, 5 October 2026: a group chat whose prompt the provider had measured past the
  // threshold was re-saved uncompressed at every step until the model refused it.
  it("summarizes a history the provider measured over the threshold even when capping changes nothing", async () => {
    const long = Array.from({ length: 10 }, (_, index) => [
      { role: "user" as const, content: `question ${index} ${"x".repeat(1_000)}` },
      { role: "assistant" as const, content: [{ type: "text" as const, text: `answer ${index} ${"y".repeat(1_000)}` }] },
    ]).flat();
    const sessionId = await newTestSession(long);
    await database().query(
      "UPDATE agent_session_state SET compaction_input_tokens = $2, compaction_prompt_message_count = $3 WHERE session_id = $1",
      [sessionId, Math.round(estimateTokens(long)) + 1_500, long.length],
    );
    const summarize = vi.fn<TurnRuntime["summarize"]>(async () => "Сводка разговора");
    const model = scriptedModel(reply("Отвечаю."));
    const turn = await startMessageTurn(sessionId, "новый вопрос");

    await runTurn(testRuntime({
      agent: testAgent({}, { selectModel: () => ({ contextWindowTokens: 8_000, model: "test-model-unused", providerOptions: undefined }) }),
      callModel: model.callModel, observer: recordingObserver().observer, summarize,
    }), turn.id, RUN);

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(model.requests[0]!.messages.slice(0, 2)).toEqual([
      { role: "user", content: "Summary of our conversation so far:" },
      { role: "assistant", content: "Сводка разговора" },
    ]);
  });

  // #331: the model refusing the summary request itself used to stop the chat for good — every
  // next message sent the same request over the same history and got the same refusal.
  it("remembers a refused summary, and the next message asks to summarize less", async () => {
    const long = Array.from({ length: 12 }, (_, index) => [
      { role: "user" as const, content: `вопрос ${index} ${"x".repeat(1_200)}` },
      { role: "assistant" as const, content: [{ type: "text" as const, text: `ответ ${index} ${"y".repeat(1_200)}` }] },
    ]).flat();
    const sessionId = await newTestSession(long);
    const runtimeWith = (summarize: TurnRuntime["summarize"], model: ReturnType<typeof scriptedModel>) => testRuntime({
      agent: testAgent({}, { selectModel: () => ({ contextWindowTokens: 8_000, model: "test-model-unused", providerOptions: undefined }) }),
      callModel: model.callModel, observer: recordingObserver().observer, summarize,
    });
    const refusals = async () => (await database().query<{ count: number }>(
      "SELECT compaction_summary_refusals AS count FROM agent_session_state WHERE session_id = $1", [sessionId],
    )).rows[0]!.count;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // An outage reaches the summary as the SDK ends its own retries: a RetryError with no status.
    const outage = () => new APICallError({
      isRetryable: true, message: "overloaded", requestBodyValues: {}, statusCode: 503, url: "https://provider.test/v1",
    });
    const transient = await runTurn(runtimeWith(async () => {
      throw new RetryError({ errors: [outage(), outage(), outage()], message: "Failed after 3 attempts", reason: "maxRetriesExceeded" });
    }, scriptedModel()), (await startMessageTurn(sessionId, "первый")).id, RUN);
    expect(transient).toMatchObject({ code: "AGENT_MODEL_TEMPORARILY_UNAVAILABLE", status: "failed" });
    expect(await refusals()).toBe(0);

    // A broken key fails every request; it is not this summary being turned down.
    const brokenKey = await runTurn(runtimeWith(async () => {
      throw Object.assign(new Error("invalid api key"), { statusCode: 401 });
    }, scriptedModel()), (await startMessageTurn(sessionId, "ключ")).id, RUN);
    expect(brokenKey).toMatchObject({ code: "AGENT_MODEL_CALL_FAILED", status: "failed" });
    expect(await refusals()).toBe(0);

    const refused = await runTurn(runtimeWith(async () => {
      throw new Error("refused: input is too long for this model");
    }, scriptedModel()), (await startMessageTurn(sessionId, "второй")).id, RUN);
    // The person is told the next message helps, not that repeating cannot.
    expect(refused).toMatchObject({ code: "AGENT_COMPACTION_SUMMARY_REFUSED", status: "failed" });
    expect(await refusals()).toBe(1);
    expect(warn.mock.calls.map((call) => JSON.parse(call[0] as string))).toContainEqual(
      expect.objectContaining({ code: "AGENT_COMPACTION_SUMMARY_REFUSED", refusals: 1, sessionId }),
    );

    const summarize = vi.fn<TurnRuntime["summarize"]>(async () => "Сводка разговора");
    const answered = await runTurn(runtimeWith(summarize, scriptedModel(reply("Отвечаю."))),
      (await startMessageTurn(sessionId, "третий")).id, RUN);
    expect(answered).toMatchObject({ status: "completed" });
    expect(summarize.mock.calls[0]![0].prompt).toContain("earlier messages omitted");
    expect(await refusals()).toBe(0);
    vi.restoreAllMocks();
  });

  it("counts the step's tool definitions before the provider has measured the history", async () => {
    const long = Array.from({ length: 8 }, (_, index) => [
      { role: "user" as const, content: `question ${index} ${"x".repeat(1_000)}` },
      { role: "assistant" as const, content: [{ type: "text" as const, text: `answer ${index} ${"y".repeat(1_000)}` }] },
    ]).flat();
    const sessionId = await newTestSession(long);
    const summarize = vi.fn<TurnRuntime["summarize"]>(async () => "Сводка разговора");
    const model = scriptedModel(reply("Отвечаю."));
    const turn = await startMessageTurn(sessionId, "новый вопрос");
    const selectModel = () => ({ contextWindowTokens: 8_000, model: "test-model-unused", providerOptions: undefined });

    // The history alone fits; with a tool whose definition is 8 000 bytes the request does not.
    await runTurn(testRuntime({
      agent: testAgent({ note: noteTool(undefined, { description: "d".repeat(8_000) }) }, { selectModel }),
      callModel: model.callModel, observer: recordingObserver().observer, summarize,
    }), turn.id, RUN);

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(model.requests[0]!.messages[0]).toEqual({ role: "user", content: "Summary of our conversation so far:" });
  });
});
