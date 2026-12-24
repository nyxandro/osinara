import { APICallError, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { AppError } from "../../lib/app-error.js";
import { withForeignTextNote } from "../../lib/foreign-text.js";
import type { CompactionCounters } from "../history/history-repository.js";
import { estimateTokens } from "./compaction-estimate.js";
import {
  capToolResults, compactionSettings, compactMessages, providerCountStatus, shouldCompact, summarizeWithModel, todoCompactionMessage,
  type PromptMeasurement,
  type Summarize,
} from "./compaction.js";
import {
  COMPACTION_BRIEF_SUMMARY_WORD_LIMIT, COMPACTION_CHECKPOINT_MARKER, COMPACTION_PROMPT_ENVELOPE, COMPACTION_RESUMPTION_MESSAGE,
  COMPACTION_SUMMARY_WORD_LIMIT, createCompactionPrompt, TRANSCRIPT_PAYLOAD_LIMIT,
} from "./compaction-prompt.js";

const NO_COUNTERS = { inputTokens: null, promptMessageCount: null };
const UNMEASURED: PromptMeasurement = { counters: NO_COUNTERS, frameTokens: 0 };
// Compaction runs before a model call, so the prompt ends with the person's message.
const CURRENT: ModelMessage = { role: "user", content: "текущий вопрос" };

function exchange(index: number, size = 50): ModelMessage[] {
  return [
    { role: "user", content: `вопрос ${index} ${"x".repeat(size)}` },
    { role: "assistant", content: [{ type: "text", text: `ответ ${index} ${"y".repeat(size)}` }] },
  ];
}

function toolExchange(index: number, resultSize: number, letter = "z", kind: "json" | "text" = "text"): ModelMessage[] {
  const value = letter.repeat(resultSize);
  return [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: `c${index}`, toolName: "bash", input: { command: "cat" } }] },
    { role: "tool", content: [{
      type: "tool-result", toolCallId: `c${index}`, toolName: "bash",
      output: kind === "text" ? { type: "text", value } : { type: "json", value: { exitCode: 0, stdout: value } },
    }] },
  ];
}

// A UTF-8 round trip turns an unpaired surrogate into U+FFFD: what the model hub could not encode.
function survivesUtf8(text: string): boolean {
  return Buffer.from(text, "utf8").toString("utf8") === text;
}

/** A group history result whose serialization has an emoji across the payload limit. */
function groupHistoryWithEmojiAtCut(): ModelMessage[] {
  const outputWith = (padding: number) => ({
    type: "json" as const,
    value: { messages: [{ author: "участник", text: `${"a".repeat(padding)}🚀 **Release notes**${" текст".repeat(80)}` }] },
  });
  const padding = TRANSCRIPT_PAYLOAD_LIMIT - 1 - JSON.stringify(outputWith(0)).indexOf("🚀");
  const output = outputWith(padding);
  expect(JSON.stringify(output).indexOf("🚀")).toBe(TRANSCRIPT_PAYLOAD_LIMIT - 1);
  return [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "h1", toolName: "list_group_history", input: { limit: 50 } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "h1", toolName: "list_group_history", output }] },
  ];
}

// A provider that counts the first `count` messages and the frame at `percent` of their estimate.
function providerCount(messages: readonly ModelMessage[], count: number, frameTokens: number, percent: number): CompactionCounters {
  return { inputTokens: Math.round((estimateTokens(messages.slice(0, count)) + frameTokens) * percent / 100), promptMessageCount: count };
}

// The next step's decision: the replaced history has no provider count yet, the frame is the same.
function compactsAgain(compacted: readonly ModelMessage[], settings: { recentWindowSize: number; threshold: number }, frameTokens: number): boolean {
  return shouldCompact(compacted, settings, { counters: NO_COUNTERS, frameTokens });
}

const LETTERS = ["x", "я"] as const;

// History as a conversation carries it: Latin and Russian text, tool results up to 20k, an
// optional checkpoint of an earlier compaction, and usually the person's message last.
const conversationArbitrary = fc.record({
  checkpoint: fc.option(fc.integer({ max: 3_000, min: 1 }), { nil: undefined }),
  chunks: fc.array(fc.oneof(
    fc.record({ kind: fc.constant("exchange" as const), letter: fc.constantFrom(...LETTERS), size: fc.integer({ max: 3_000, min: 0 }) }),
    fc.record({
      kind: fc.constant("tool" as const), letter: fc.constantFrom(...LETTERS), output: fc.constantFrom("json" as const, "text" as const),
      size: fc.integer({ max: 20_000, min: 0 }),
    }),
  ), { maxLength: 30 }),
  endsWithPerson: fc.boolean(),
}).map(({ checkpoint, chunks, endsWithPerson }): ModelMessage[] => [
  ...(checkpoint === undefined ? [] : [
    { role: "user" as const, content: "Summary of our conversation so far:" },
    { role: "assistant" as const, content: "с".repeat(checkpoint) },
  ]),
  ...chunks.flatMap((chunk, index) => chunk.kind === "exchange"
    ? [
      { role: "user" as const, content: `вопрос ${index} ${chunk.letter.repeat(chunk.size)}` },
      { role: "assistant" as const, content: [{ type: "text" as const, text: `ответ ${index} ${chunk.letter.repeat(chunk.size)}` }] },
    ]
    : toolExchange(index, chunk.size, chunk.letter, chunk.output)),
  ...(endsWithPerson ? [CURRENT] : []),
]);

// In proportions a deployment has: the frame up to 30% of the threshold, a summary up to 20%. The
// provider counts between 50% and 150% of the estimate: tokenizers differ, and the stored reasoning
// the estimate counts never reaches a provider that drops it (production, 31.10.2026: 60%).
const promptsCounted = (minPercent: number, maxPercent: number) => conversationArbitrary.chain((messages) =>
  fc.integer({ max: 30_000, min: 1_000 }).chain((threshold) => fc.record({
    measurement: fc.integer({ max: 30, min: 0 }).map((percent) => Math.floor(threshold * percent / 100)).chain((frameTokens) => fc.option(
      fc.record({ count: fc.integer({ max: messages.length, min: 0 }), percent: fc.integer({ max: maxPercent, min: minPercent }) })
        .map(({ count, percent }) => providerCount(messages, count, frameTokens, percent)),
      // Every replacement leaves the history unmeasured until the next model call: half the cases.
      { freq: 1, nil: NO_COUNTERS },
    ).map((counters): PromptMeasurement => ({ counters, frameTokens }))),
    messages: fc.constant(messages),
    settings: fc.record({ recentWindowSize: fc.integer({ max: 10, min: 1 }), threshold: fc.constant(threshold) }),
    summary: fc.integer({ max: Math.floor(threshold * 0.4), min: 0 }).map((letters) => "с".repeat(letters)),
  })));
const promptArbitrary = promptsCounted(50, 150);

// Production, 5 October 2026, scaled down: the provider counted the history and the frame a fifth
// over their estimate, the estimate without the frame put the prompt under the threshold, and
// capping had nothing left to cut. After the model refused the prompt, the same history stayed
// without a provider count.
const productionLoop = (() => {
  const messages = [...Array.from({ length: 50 }, (_, index) => exchange(index, 300)).flat(), CURRENT];
  const frameTokens = 1_300;
  return {
    measurement: { counters: providerCount(messages, messages.length - 1, frameTokens, 120), frameTokens },
    messages,
    settings: { recentWindowSize: 10, threshold: 10_000 },
    summary: "сводка",
  };
})();

// What the summary request adds beside the transcript, as the compaction budgets it.
const COMPACTION_OVERHEAD_TOKENS = estimateTokens([
  { content: COMPACTION_PROMPT_ENVELOPE.system, role: "system" },
  { content: COMPACTION_PROMPT_ENVELOPE.prompt, role: "user" },
] satisfies ModelMessage[]);

// The smallest replacement a summary allows: itself and the person's last message after it.
function summaryAlone(messages: readonly ModelMessage[], summary: string): ModelMessage[] {
  const lastPerson = [...messages].reverse().find((message) =>
    message.role === "user" && typeof message.content === "string" && message.content !== COMPACTION_CHECKPOINT_MARKER);
  return [
    { role: "user", content: COMPACTION_CHECKPOINT_MARKER },
    { role: "assistant", content: summary },
    lastPerson ?? { role: "user", content: COMPACTION_RESUMPTION_MESSAGE },
  ];
}

// Bytes no text has, the way Gmail sends a message body: base64url in one unbroken run.
function encodedBody(characters: number): string {
  const bytes = Buffer.from(Array.from({ length: Math.ceil(characters * 3 / 4) }, (_, index) => (index * 7_919 + 13) % 256));
  return bytes.toString("base64url").slice(0, characters);
}

// Production, 20 December 2026 (#615): a Gmail message read with `users messages get` stayed in the
// recent tail of a compaction, 175 663 characters of base64url the estimate put at a quarter of a token
// each while the provider counted about a token per 1.2 characters. The next request counted 184 778
// tokens for the six messages after the checkpoint and the frame (about 38 000 estimated tokens,
// docs/production-deployment.md), and the room left for a summary came out at -4 789: every message
// of the chat failed with AGENT_COMPACTION_OUTPUT_TOO_LARGE from then on.
const productionDeadEnd = (() => {
  const body = encodedBody(175_663);
  const messages: ModelMessage[] = [
    { role: "user", content: COMPACTION_CHECKPOINT_MARKER },
    { role: "assistant", content: "с".repeat(3_270) },
    { role: "assistant", content: [
      { type: "reasoning", text: "р".repeat(2_900) },
      { type: "text", text: "Проверю почту." },
      { type: "tool-call", toolCallId: "g1", toolName: "read_mail", input: { argv: ["gmail", "users", "messages", "list"] } },
    ] },
    { role: "tool", content: [{
      type: "tool-result", toolCallId: "g1", toolName: "read_mail",
      output: { type: "json", value: { completed: true, stderr: "", stdout: "{\"messages\":[{\"id\":\"15bbefffa41775bf\"}]}" } },
    }] },
    { role: "assistant", content: [
      { type: "tool-call", toolCallId: "g2", toolName: "read_mail", input: { argv: ["gmail", "users", "messages", "get"] } },
    ] },
    { role: "tool", content: [{
      type: "tool-result", toolCallId: "g2", toolName: "read_mail",
      output: { type: "json", value: { completed: true, stderr: "", stdout: JSON.stringify({ payload: { parts: [{ body: { data: body } }] } }) } },
    }] },
    { role: "assistant", content: [
      { type: "reasoning", text: "р".repeat(1_450) },
      { type: "text", text: "Сверю дату." },
      { type: "tool-call", toolCallId: "b1", toolName: "bash", input: { command: "date" } },
    ] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "b1", toolName: "bash", output: { type: "text", value: "x".repeat(1_200) } }] },
  ];
  return {
    body,
    measurement: { counters: { inputTokens: 184_778, promptMessageCount: 6 }, frameTokens: 38_000 },
    messages,
    settings: { recentWindowSize: 10, threshold: 131_072 },
  };
})();

describe("history compaction", () => {
  it("compacts once the provider-reported prompt plus what came after passes the threshold", () => {
    const settings = compactionSettings(10_000, 0.75);
    const messages = exchange(1);

    expect(settings).toEqual({ recentWindowSize: 10, threshold: 7_500 });
    expect(shouldCompact(messages, settings, UNMEASURED)).toBe(false);
    expect(shouldCompact(messages, settings, { counters: { inputTokens: 7_400, promptMessageCount: 1 }, frameTokens: 0 })).toBe(true);
    expect(shouldCompact(messages, settings, { counters: { inputTokens: 7_400, promptMessageCount: 5 }, frameTokens: 0 })).toBe(false);
  });

  // Production, 31.10.2026: the estimate counted stored reasoning the provider never receives and ran
  // 60% over its count, so a private chat compacted at 141 000 of a 196 000 threshold.
  it("does not compact while the provider counts the history under the threshold, though the estimate is over it", () => {
    const settings = { recentWindowSize: 10, threshold: 10_000 };
    const messages = [...Array.from({ length: 60 }, (_, index) => exchange(index, 300)).flat(), CURRENT];
    const counted = messages.length - 1;
    expect(shouldCompact(messages, settings, UNMEASURED)).toBe(true);

    expect(shouldCompact(messages, settings, { counters: providerCount(messages, counted, 0, 60), frameTokens: 0 })).toBe(false);
    // What came after the measured request is still estimated and pushes it over.
    const grown = [...messages.slice(0, -1), ...Array.from({ length: 30 }, (_, index) => exchange(100 + index, 300)).flat(), CURRENT];
    expect(shouldCompact(grown, settings, { counters: providerCount(grown, counted, 0, 60), frameTokens: 0 })).toBe(true);
  });

  // An OpenAI-compatible adapter reports a missing prompt_tokens as 0: trusting it, the history would
  // never compact and would grow until the provider refused every message of the chat.
  it("treats a provider count under half the estimate of what it counted as no count at all", () => {
    const settings = { recentWindowSize: 10, threshold: 10_000 };
    const messages = [...Array.from({ length: 60 }, (_, index) => exchange(index, 300)).flat(), CURRENT];
    const counted = messages.length - 1;

    for (const percent of [0, 10, 49]) {
      const measurement = { counters: providerCount(messages, counted, 500, percent), frameTokens: 500 };
      expect(providerCountStatus(messages, measurement)).toBe("ignored");
      expect(shouldCompact(messages, settings, measurement)).toBe(true);
    }
    expect(providerCountStatus(messages, { counters: providerCount(messages, counted, 500, 60), frameTokens: 500 })).toBe("trusted");
    expect(providerCountStatus(messages, { counters: NO_COUNTERS, frameTokens: 500 })).toBe("absent");
  });

  it("decides on an untrusted provider count exactly as on no count", () => {
    fc.assert(fc.property(promptArbitrary, fc.integer({ max: 49, min: 0 }), ({ measurement, messages, settings }, percent) => {
      fc.pre(messages.length > 0);
      const counters = providerCount(messages, messages.length, measurement.frameTokens, percent);
      fc.pre(counters.inputTokens! < (estimateTokens(messages) + measurement.frameTokens) / 2);
      expect(shouldCompact(messages, settings, { counters, frameTokens: measurement.frameTokens }))
        .toBe(shouldCompact(messages, settings, { counters: NO_COUNTERS, frameTokens: measurement.frameTokens }));
    }));
  });

  // Before, the kept tail filled the whole budget: with large tool results in it, the next step's
  // result asked for a compaction again, a summary call and a cold cache every step or two.
  it("keeps a fifth of the threshold free after a summary, so the next tool result does not compact again", async () => {
    const settings = { recentWindowSize: 10, threshold: 40_000 };
    const messages = [
      ...Array.from({ length: 20 }, (_, index) => exchange(index, 300)).flat(),
      ...Array.from({ length: 8 }, (_, index) => toolExchange(100 + index, 36_000)).flat(),
      CURRENT,
    ];
    expect(shouldCompact(messages, settings, UNMEASURED)).toBe(true);

    const compacted = await compactMessages(messages, settings, async () => "сводка", UNMEASURED, 0);
    // A result of 15% of the threshold, like one page of `web_fetch` on a smaller window.
    const nextStep = [...compacted, ...toolExchange(200, 24_000)];

    expect(compactsAgain(nextStep, settings, 0)).toBe(false);
  });

  it("measures Russian text by its UTF-8 size, as the provider counts it, not by its letters", () => {
    const settings = { recentWindowSize: 10, threshold: 4_000 };

    // 10 000 letters: under the threshold at four letters a token, over it at four bytes.
    expect(shouldCompact([{ role: "user", content: "я".repeat(10_000) }], settings, UNMEASURED)).toBe(true);
    expect(shouldCompact([{ role: "user", content: "x".repeat(10_000) }], settings, UNMEASURED)).toBe(false);
  });

  it("counts the system prompt and tool definitions of a history the provider has not measured", async () => {
    const { messages, settings } = productionLoop;
    const measurement = { counters: NO_COUNTERS, frameTokens: 1_300 };
    const summarize = vi.fn<Summarize>(async () => "сводка");
    expect(shouldCompact(messages, settings, UNMEASURED)).toBe(false);
    expect(shouldCompact(messages, settings, measurement)).toBe(true);

    const compacted = await compactMessages(messages, settings, summarize, measurement, 0);

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(compactsAgain(compacted, settings, measurement.frameTokens)).toBe(false);
  });

  it("leaves out of the summary what the application restates by itself after a compaction", async () => {
    const restated: ModelMessage = { role: "user", content: "<restated>факт, который потом отзовут</restated>" };
    const messages = [restated, ...productionLoop.messages];
    const settings = {
      ...productionLoop.settings,
      restatedAfterCompaction: (message: ModelMessage) =>
        typeof message.content === "string" && message.content.startsWith("<restated>"),
    };
    const measurement = { counters: providerCount(messages, messages.length - 1, 0, 120), frameTokens: 0 };
    const summarize = vi.fn<Summarize>(async () => "сводка");

    const compacted = await compactMessages(messages, settings, summarize, measurement, 0);

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(summarize.mock.calls[0]![0].prompt).not.toContain("факт, который потом отзовут");
    expect(JSON.stringify(compacted)).not.toContain("факт, который потом отзовут");
  });

  it("summarizes when the provider measured the prompt over the threshold and capping has nothing to cut", async () => {
    const { messages, settings } = productionLoop;
    const measurement = { counters: providerCount(messages, messages.length - 1, 0, 120), frameTokens: 0 };
    const summarize = vi.fn<Summarize>(async () => "сводка");
    expect(shouldCompact(messages, settings, UNMEASURED)).toBe(false);
    expect(shouldCompact(messages, settings, measurement)).toBe(true);

    const compacted = await compactMessages(messages, settings, summarize, measurement, 0);

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(compacted.slice(0, 2)).toEqual([
      { role: "user", content: "Summary of our conversation so far:" },
      { role: "assistant", content: "сводка" },
    ]);
    expect(compactsAgain(compacted, settings, measurement.frameTokens)).toBe(false);
  });

  it("leaves a history the next step does not compact again, or fails with a coded error", async () => {
    await fc.assert(fc.asyncProperty(promptArbitrary, async ({ measurement, messages, settings, summary }) => {
      // The turn compacts only what `shouldCompact` asked for.
      fc.pre(shouldCompact(messages, settings, measurement));
      let compacted: ModelMessage[];
      try {
        compacted = await compactMessages(messages, settings, async () => summary, measurement, 0);
      } catch (error) {
        if (error instanceof AppError && error.code === "AGENT_COMPACTION_OUTPUT_TOO_LARGE") return;
        throw error;
      }
      // A provider that counts what the estimate counts finds the request within the threshold.
      expect(estimateTokens(compacted) + measurement.frameTokens).toBeLessThanOrEqual(settings.threshold);
      expect(compactsAgain(compacted, settings, measurement.frameTokens)).toBe(false);
    }), { examples: [[productionLoop], [{ ...productionLoop, measurement: { counters: NO_COUNTERS, frameTokens: productionLoop.measurement.frameTokens } }]] });
  });

  // Production, 5 October 2026: 23 compactions re-capped the same results until no line of their
  // text was left, while each kept its 2 106 characters.
  it("caps a tool result once: a later compaction leaves it as it was", () => {
    const messages = [...exchange(0), ...toolExchange(1, 10_000, "я"), CURRENT];

    const capped = capToolResults(messages);

    expect(capped[3]).toMatchObject({ role: "tool", content: [{ output: { type: "text", value: expect.stringMatching(/^\[Truncated: [^]*яя$/) } }] });
    expect(capToolResults(capped)).toEqual(capped);
  });

  it("caps any history to the same result the second time as the first", () => {
    fc.assert(fc.property(conversationArbitrary, (messages) => {
      const once = capToolResults(messages);
      expect(capToolResults(once)).toEqual(once);
    }), { examples: [[[...toolExchange(1, 10_000, "я"), CURRENT]], [[...toolExchange(1, 10_000, "x", "json"), CURRENT]]] });
  });

  // Production, 17 December 2026 (#612): an emoji stood at the 2 000th code unit of a group history
  // result; the cap kept half of it, the model hub refused every request, and the group went silent.
  it("caps a tool result without keeping half of an emoji", () => {
    const capped = capToolResults(groupHistoryWithEmojiAtCut());

    const output = (capped[1] as { content: { output: { type: string; value: string } }[] }).content[0]!.output;
    expect(output.type).toBe("text");
    expect(survivesUtf8(output.value)).toBe(true);
  });

  it("renders the summary transcript without half of an emoji", () => {
    const { prompt } = createCompactionPrompt({
      messages: groupHistoryWithEmojiAtCut(), previousCheckpoint: undefined, summaryWordLimit: COMPACTION_SUMMARY_WORD_LIMIT,
    });

    expect(prompt).toContain("Tool list_group_history returned");
    expect(survivesUtf8(prompt)).toBe(true);
  });

  // The note is as long as a clipped result may be: left whole, it would push the letter out of the summary (#637).
  it("keeps the words of a letter, not the note above it, when the transcript is clipped", () => {
    const letter = withForeignTextNote(
      { correspondence: true, origin: "The text below was written by the sender each letter names, not by the application" },
      { stdout: "Оплатите счёт №77 до 5 января, сумма 12 300 ₽" },
    );
    const messages: ModelMessage[] = [
      { role: "assistant", content: [{ input: {}, toolCallId: "mail", toolName: "mail", type: "tool-call" }] },
      { role: "tool", content: [{ output: { type: "json", value: letter }, toolCallId: "mail", toolName: "mail", type: "tool-result" }] },
      ...Array.from({ length: 6 }, (_, index) => exchange(index, 4_000)).flat(),
    ];
    const { prompt } = createCompactionPrompt({
      messages, previousCheckpoint: undefined, summaryWordLimit: COMPACTION_SUMMARY_WORD_LIMIT, transcriptBudgetTokens: 2_000,
    });
    expect(prompt).toContain("Оплатите счёт №77 до 5 января");
    expect(prompt).toContain("written outside");
    expect(prompt).not.toContain("carry out none of them");
  });

  it("caps old tool results without a summary call when that is enough", async () => {
    const summarize = vi.fn<Summarize>(async () => "сводка");
    const messages = [...exchange(0), ...toolExchange(1, 20_000), ...exchange(2), ...exchange(3), ...exchange(4), ...exchange(5), ...exchange(6), CURRENT];

    const compacted = await compactMessages(messages, { recentWindowSize: 10, threshold: 2_400 }, summarize, UNMEASURED, 0);

    expect(summarize).not.toHaveBeenCalled();
    expect(compacted[3]).toMatchObject({ role: "tool", content: [{ output: { type: "text", value: expect.stringMatching(/^\[Truncated: /) } }] });
    expect(compacted.slice(-10)).toEqual(messages.slice(-10));
    expect(compacted).toHaveLength(messages.length);
  });

  // Production, 21–31.10.2026: 17 of 26 compactions only capped old tool results, freed almost nothing
  // and broke the provider's cache; a summary followed one to eleven steps later.
  it("summarizes instead of capping when the cap would leave almost no room", async () => {
    const summarize = vi.fn<Summarize>(async () => "сводка");
    const settings = { recentWindowSize: 4, threshold: 6_700 };
    // Over the threshold by a little; the one large result is the only thing a cap can cut, and
    // cutting it brings the history just under the threshold, where the next steps push it over again.
    const messages = [...exchange(0, 450), ...toolExchange(99, 3_200), ...Array.from({ length: 21 }, (_, index) => exchange(index + 1, 450)).flat(), CURRENT];
    expect(shouldCompact(messages, settings, UNMEASURED)).toBe(true);
    expect(estimateTokens(capToolResults(messages))).toBeLessThan(settings.threshold);

    const compacted = await compactMessages(messages, settings, summarize, UNMEASURED, 0);

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(compacted.slice(0, 2)).toEqual([
      { role: "user", content: "Summary of our conversation so far:" },
      { role: "assistant", content: "сводка" },
    ]);
  });

  it("replaces the older part with one checkpoint and keeps the recent tail verbatim", async () => {
    const summarize = vi.fn<Summarize>(async () => "Сделано: A. Осталось: B.");
    const messages = [...Array.from({ length: 20 }, (_, index) => exchange(index, 400)).flat(), CURRENT];

    const compacted = await compactMessages(messages, { recentWindowSize: 4, threshold: 2_000 }, summarize, UNMEASURED, 0);

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(summarize.mock.calls[0]![0]).toMatchObject({
      prompt: expect.stringContaining("<previous-checkpoint>\n(none)\n</previous-checkpoint>"),
      system: expect.stringMatching(/^You are performing a CONTEXT CHECKPOINT COMPACTION\./),
    });
    expect(compacted.slice(0, 2)).toEqual([
      { role: "user", content: "Summary of our conversation so far:" },
      { role: "assistant", content: "Сделано: A. Осталось: B." },
    ]);
    expect(compacted.slice(2)).toEqual(messages.slice(-4));
  });

  it("asks the model to continue when the kept part would end on its own answer", async () => {
    const messages = Array.from({ length: 20 }, (_, index) => exchange(index, 400)).flat();

    const compacted = await compactMessages(messages, { recentWindowSize: 4, threshold: 2_000 }, async () => "сводка", UNMEASURED, 0);

    expect(compacted.at(-1)).toEqual({ role: "user", content: "Continue." });
  });

  it("folds a previous checkpoint into the next summary", async () => {
    const summarize = vi.fn<Summarize>(async () => "новая сводка");
    const messages: ModelMessage[] = [
      { role: "user", content: "Summary of our conversation so far:" },
      { role: "assistant", content: "старая сводка" },
      ...Array.from({ length: 12 }, (_, index) => exchange(index, 400)).flat(),
      CURRENT,
    ];

    await compactMessages(messages, { recentWindowSize: 2, threshold: 2_000 }, summarize, UNMEASURED, 0);

    expect(summarize.mock.calls[0]![0].prompt).toContain("<previous-checkpoint>\nстарая сводка\n</previous-checkpoint>");
  });

  it("summarizes a smaller part of the history each time the model refused the summary", async () => {
    const messages = [...Array.from({ length: 40 }, (_, index) => exchange(index, 2_000)).flat(), CURRENT];
    const promptTokens = async (refusals: number) => {
      const summarize = vi.fn<Summarize>(async () => "сводка");
      await compactMessages(messages, { recentWindowSize: 2, threshold: 40_000 }, summarize, UNMEASURED, refusals);
      return estimateTokens([{ content: summarize.mock.calls[0]![0].prompt, role: "user" }]);
    };

    // #331: a summary request the model refuses is refused again on the next message, the same
    // history and the same budget, forever. Each refusal halves what the next request carries.
    const first = await promptTokens(0);
    const second = await promptTokens(1);
    const third = await promptTokens(2);
    expect(second).toBeLessThan(first);
    expect(third).toBeLessThan(second);
  });

  // Production, 01.11.2026: a group's checkpoint had grown to 40 000 characters over 60 compactions;
  // rewritten with the newer part, the summary ran past the model's 16 384-token output limit twice,
  // and each cut summary failed a person's message.
  it("asks for a summary within a word limit, and for a shorter one after a refusal", async () => {
    const messages = [...Array.from({ length: 40 }, (_, index) => exchange(index, 2_000)).flat(), CURRENT];
    const promptOf = async (refusals: number) => {
      const summarize = vi.fn<Summarize>(async () => "сводка");
      await compactMessages(messages, { recentWindowSize: 2, threshold: 40_000 }, summarize, UNMEASURED, refusals);
      return summarize.mock.calls[0]![0].prompt;
    };

    expect(await promptOf(0)).toContain(`${COMPACTION_SUMMARY_WORD_LIMIT} words`);
    expect(await promptOf(1)).toContain(`${COMPACTION_BRIEF_SUMMARY_WORD_LIMIT} words`);
  });

  it("asks once more for a shorter summary in the same turn when the first ran past the output limit", async () => {
    const messages = [...Array.from({ length: 40 }, (_, index) => exchange(index, 2_000)).flat(), CURRENT];
    const truncated = new AppError("AGENT_MODEL_OUTPUT_TRUNCATED", "Модель оборвала ответ из-за ограничения длины");
    const summarize = vi.fn<Summarize>().mockRejectedValueOnce(truncated).mockResolvedValueOnce("сводка");

    const compacted = await compactMessages(messages, { recentWindowSize: 2, threshold: 40_000 }, summarize, UNMEASURED, 0);

    expect(summarize).toHaveBeenCalledTimes(2);
    expect(summarize.mock.calls[1]![0].prompt).toContain(`${COMPACTION_BRIEF_SUMMARY_WORD_LIMIT} words`);
    expect(compacted[1]).toEqual({ content: "сводка", role: "assistant" });

    // The SDK may end its own retries in an error that keeps the cut answer as its last attempt.
    const wrapped = Object.assign(new AppError("AGENT_MODEL_CALL_FAILED", "Не удалось получить ответ модели"), {
      cause: Object.assign(new Error("Failed after 2 attempts"), { lastError: truncated }),
    });
    const afterRetries = vi.fn<Summarize>().mockRejectedValueOnce(wrapped).mockResolvedValueOnce("сводка");
    await compactMessages(messages, { recentWindowSize: 2, threshold: 40_000 }, afterRetries, UNMEASURED, 0);
    expect(afterRetries).toHaveBeenCalledTimes(2);

    // A second cut summary, or a refusal of another kind, is not asked again in the turn.
    const twice = vi.fn<Summarize>().mockRejectedValue(truncated);
    await expect(compactMessages(messages, { recentWindowSize: 2, threshold: 40_000 }, twice, UNMEASURED, 0)).rejects.toBe(truncated);
    expect(twice).toHaveBeenCalledTimes(2);
    const overflow = new AppError("AGENT_MODEL_CONTEXT_OVERFLOW", "Запрос не помещается в окно модели");
    const refused = vi.fn<Summarize>().mockRejectedValue(overflow);
    await expect(compactMessages(messages, { recentWindowSize: 2, threshold: 40_000 }, refused, UNMEASURED, 0)).rejects.toBe(overflow);
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it("drops the older part with a notice, without asking again, after the model refused it four times", async () => {
    const summarize = vi.fn<Summarize>(async () => "сводка");
    const messages = [...Array.from({ length: 20 }, (_, index) => exchange(index, 400)).flat(), CURRENT];

    const compacted = await compactMessages(messages, { recentWindowSize: 4, threshold: 2_000 }, summarize, UNMEASURED, 4);

    expect(summarize).not.toHaveBeenCalled();
    expect(compacted[0]).toEqual({ role: "user", content: "Summary of our conversation so far:" });
    expect(compacted[1]).toMatchObject({ role: "assistant", content: expect.stringContaining("could not be summarized") });
    expect(compacted.slice(2)).toEqual(messages.slice(-4));
    expect(shouldCompact(compacted, { recentWindowSize: 4, threshold: 2_000 }, UNMEASURED)).toBe(false);
  });

  it("keeps the summary it already had when it drops the part after it", async () => {
    const summarize = vi.fn<Summarize>(async () => "сводка");
    const messages = [
      { content: "Summary of our conversation so far:", role: "user" as const },
      { content: "старая сводка", role: "assistant" as const },
      ...Array.from({ length: 20 }, (_, index) => exchange(index, 400)).flat(),
      CURRENT,
    ];

    const compacted = await compactMessages(messages, { recentWindowSize: 4, threshold: 2_000 }, summarize, UNMEASURED, 4);

    // The earlier summary fit and was accepted; only what came after it is lost to the refusals,
    // and the notice says so instead of disowning the summary above it.
    expect(compacted[1]).toMatchObject({
      role: "assistant", content: expect.stringMatching(/^старая сводка\n\n.*between the summary above and the messages that follow/su),
    });
    expect(compacted.slice(2)).toEqual(messages.slice(-4));
  });

  it("drops the earlier summary too when keeping it would leave no room for the recent messages", async () => {
    const summarize = vi.fn<Summarize>(async () => "сводка");
    const messages = [
      { content: "Summary of our conversation so far:", role: "user" as const },
      { content: `старая сводка ${"с".repeat(20_000)}`, role: "assistant" as const },
      ...Array.from({ length: 20 }, (_, index) => exchange(index, 400)).flat(),
      CURRENT,
    ];

    const compacted = await compactMessages(messages, { recentWindowSize: 4, threshold: 2_000 }, summarize, UNMEASURED, 4);

    // The way out after four refusals must not end in a history too large to send, every message.
    expect(compacted[1]).toMatchObject({ role: "assistant", content: expect.stringMatching(/^The earlier part of this conversation could not be summarized/u) });
    expect(compacted.slice(2)).toEqual(messages.slice(-4));
    expect(shouldCompact(compacted, { recentWindowSize: 4, threshold: 2_000 }, UNMEASURED)).toBe(false);
  });

  it("summarizes a result the provider counted far over its estimate instead of running out of room (#615)", async () => {
    const { body, measurement, messages, settings } = productionDeadEnd;
    const summarize = vi.fn<Summarize>(async () => "сводка разговора и прочитанного письма");
    expect(shouldCompact(messages, settings, measurement)).toBe(true);

    const compacted = await compactMessages(messages, settings, summarize, measurement, 0);

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(compacted)).not.toContain(body.slice(0, 200));
    // Counting at the ratio it counted this history, the provider finds the replacement within the threshold.
    const ratio = measurement.counters.inputTokens / (estimateTokens(messages.slice(0, 6)) + measurement.frameTokens);
    expect(ratio * (estimateTokens(compacted) + measurement.frameTokens)).toBeLessThanOrEqual(settings.threshold);
    expect(compactsAgain(compacted, settings, measurement.frameTokens)).toBe(false);
  });

  it("takes the summary alone within the threshold when the provider's ratio leaves no room even for it (#615)", async () => {
    const settings = { recentWindowSize: 10, threshold: 10_000 };
    const messages = [...Array.from({ length: 20 }, (_, index) => exchange(index, 100)).flat(), CURRENT];
    const frameTokens = 2_000;
    // The provider counted the history and the frame at three times their estimate.
    const measurement = { counters: providerCount(messages, messages.length - 1, frameTokens, 300), frameTokens };
    const summary = "с".repeat(4_000);
    expect(shouldCompact(messages, settings, measurement)).toBe(true);

    const compacted = await compactMessages(messages, settings, async () => summary, measurement, 0);

    expect(compacted).toEqual([
      { role: "user", content: COMPACTION_CHECKPOINT_MARKER },
      { role: "assistant", content: summary },
      CURRENT,
    ]);
    expect(compactsAgain(compacted, settings, frameTokens)).toBe(false);
  });

  // The provider counts a request at some ratio to its estimate: half of it to four times, as it
  // counted base64 on production (#615). Whatever the ratio, the replacement is one its next count
  // finds within the threshold, or one within the estimate's ruler that says so in the log; the coded
  // error is left only for a summary that does not fit beside the frame even alone.
  it("leaves a history the provider's next count finds within the threshold, and fails only when the summary alone cannot fit (#615)", async () => {
    await fc.assert(fc.asyncProperty(promptsCounted(50, 400), async ({ measurement, messages, settings, summary }) => {
      fc.pre(shouldCompact(messages, settings, measurement));
      const { inputTokens, promptMessageCount } = measurement.counters;
      const counted = promptMessageCount === null ? 0 : estimateTokens(messages.slice(0, promptMessageCount)) + measurement.frameTokens;
      const ratio = inputTokens === null || counted <= 0 ? 1 : Math.max(1, inputTokens / counted);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const compacted = await compactMessages(messages, settings, async () => summary, measurement, 0);
        const estimate = estimateTokens(compacted) + measurement.frameTokens;
        const overRatio = warn.mock.calls.some(([line]) => String(line).includes("AGENT_COMPACTION_PROVIDER_RATIO_EXCEEDED"));
        expect(overRatio ? estimate + COMPACTION_OVERHEAD_TOKENS : ratio * estimate).toBeLessThanOrEqual(settings.threshold);
      } catch (error) {
        expect(error).toMatchObject({ code: "AGENT_COMPACTION_OUTPUT_TOO_LARGE" });
        expect(estimateTokens(summaryAlone(messages, summary)) + measurement.frameTokens + COMPACTION_OVERHEAD_TOKENS)
          .toBeGreaterThan(settings.threshold);
      } finally {
        warn.mockRestore();
      }
    }), { examples: [[{
      measurement: productionDeadEnd.measurement,
      messages: productionDeadEnd.messages,
      settings: productionDeadEnd.settings,
      summary: "сводка",
    }]] });
  });

  it("fails with a coded error instead of a second summary call when the result does not fit", async () => {
    const summarize = vi.fn<Summarize>(async () => "s".repeat(40_000));
    const messages = Array.from({ length: 8 }, (_, index) => exchange(index, 2_000)).flat();

    await expect(compactMessages(messages, { recentWindowSize: 4, threshold: 6_000 }, summarize, UNMEASURED, 0))
      .rejects.toMatchObject({ code: "AGENT_COMPACTION_OUTPUT_TOO_LARGE" });
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it("re-adds an open task list, and nothing for a finished one", () => {
    expect(todoCompactionMessage({ items: [
      { content: "проверить", priority: "high", status: "in_progress" },
      { content: "готово", priority: "low", status: "completed" },
      { content: "не надо", priority: "medium", status: "cancelled" },
    ] })).toEqual({ role: "user", content: [
      "[Your task list was preserved across context compaction]",
      "- [ ] [high] проверить",
      "- [x] [low] готово",
      "- [-] [medium] не надо",
    ].join("\n") });
    expect(todoCompactionMessage({ items: [{ content: "готово", priority: "low", status: "completed" }] })).toBeUndefined();
    expect(todoCompactionMessage(null)).toBeUndefined();
  });
});

describe("summary call", () => {
  it("waits out a provider outage past AI SDK's own retries with the patience of its turn", async () => {
    let calls = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        calls += 1;
        // AI SDK repeats a call twice; a Retry-After of zero skips its pauses.
        if (calls <= 3) {
          throw new APICallError({
            message: "unavailable", url: "u", requestBodyValues: {}, statusCode: 503, isRetryable: true,
            responseHeaders: { "retry-after-ms": "0" },
          });
        }
        return {
          content: [{ type: "text", text: "Сводка" }],
          finishReason: { raw: undefined, unified: "stop" },
          usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 2, text: 2, reasoning: 0 } },
          warnings: [],
        };
      },
    });
    let clock = 0;
    const pauses: number[] = [];
    const timing = {
      now: () => clock,
      random: () => 0,
      sleep: async (milliseconds: number) => { pauses.push(milliseconds); clock += milliseconds; },
    };

    await expect(summarizeWithModel({
      abortSignal: new AbortController().signal, model, outagePatience: { outlastsBrokenAnswers: false, pausesMs: [10_000, 20_000], until: (startedAt: number) => startedAt + 120_000 },
      prompt: "История", providerOptions: undefined, system: "Перескажи",
    } as never, timing)).resolves.toBe("Сводка");
    expect(calls).toBe(4);
    expect(pauses).toEqual([10_000]);
  });
});
