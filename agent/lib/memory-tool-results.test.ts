/**
 * Model-facing memory tool result contract tests.
 *
 * Constructs covered:
 * - `remember`: persists the main agent's source-backed decision and optional atomic thread action.
 * - Tool results expose only opaque memory/thread refs and preserve immediate undo guidance.
 * - `manage_memory` list: projects internal records while preserving an opaque pagination cursor; the
 *   list is an action of the memory tool since #457, and the page reaches the repository as asked.
 * - `search_memories`: returns the already-safe retrieval DTO unchanged.
 * - `remember`: a stop before retiring the current version of a property is an answer with that
 *   version's text, never a logged failure; `replaces` reaches the repository as the model sent it.
 * - Both reading tools journal what they put in front of the model, so a record the answer rests on
 *   counts as used (#339); a failed journal write is logged and costs the person nothing.
 * - `executeNonStreamingTool`: rejects an unexpected streaming result before object assertions.
 */
import type { ToolContext, ToolDefinition } from "../runtime/tool.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const {
  createMemory,
  listMemories,
  logMemoryWriteEvent,
  requireWritableScope,
  recordShownRefs,
  resolveMemoryTurnSource,
  retrieveMemories,
  searchEventWindow,
} = vi.hoisted(() => ({
  recordShownRefs: vi.fn(),
  createMemory: vi.fn(),
  listMemories: vi.fn(),
  logMemoryWriteEvent: vi.fn(),
  requireWritableScope: vi.fn((_authorization: unknown, scope: string) => scope),
  resolveMemoryTurnSource: vi.fn(),
  retrieveMemories: vi.fn(),
  searchEventWindow: vi.fn(),
}));

// No database behind these records: none of them is about a person.
vi.mock("./memory-source-message.js", () => ({
  withSourceMessages: vi.fn(async (_auth: unknown, memories: readonly unknown[]) => [...memories]),
}));
vi.mock("./memory-subject-person.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./memory-subject-person.js")>(),
  loadMemorySubjectPeople: vi.fn(async () => new Map()),
  loadWrittenMemorySubjectPeople: vi.fn(async () => new Map()),
}));
vi.mock("./memory-context.js", () => ({
  requireMemoryAuthorization: () => ({ familyId: "family-1", scopes: ["personal"] }),
  requireWritableScope,
}));
vi.mock("./memory-content-policy.js", () => ({
  requireAllowedMemoryContent: (content: string) => content,
}));
vi.mock("./memory-repository.js", () => ({
  memoryRepository: { create: createMemory, list: listMemories },
}));
vi.mock("./memory-retrieval.js", () => ({
  retrieveRelevantMemories: retrieveMemories,
}));
vi.mock("./memory-event-window-repository.js", () => ({
  MEMORY_EVENT_WINDOW_LIMIT: 20,
  memoryEventWindowRepository: { search: searchEventWindow },
}));
vi.mock("./current-time-repository.js", () => ({
  currentTimeRepository: { findUserTimezone: vi.fn(async () => "Europe/Moscow") },
}));
vi.mock("./memory-observability.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./memory-observability.js")>(),
  logMemoryWriteEvent,
}));
vi.mock("./memory-show-journal.js", () => ({
  memoryShowJournal: { recordShownRefs },
}));
vi.mock("./memory-turn-source.js", () => ({
  resolveMemoryTurnSource,
}));
vi.mock("./session-auth.js", () => ({
  resolveSessionCaller: () => ({
    attributes: {
      telegramConversationId: "conversation-1",
      telegramTimelineEntryId: "timeline-entry-1",
    },
  }),
}));
import { AppError } from "./app-error.js";
import manageMemory from "./tools/manage_memory.js";
import { MemoryAttributeReplacementRefusal } from "./memory-attribute-replacement-refusal.js";
import { MemoryNeighbourRefusal } from "./memory-neighbour-gate.js";
import { MemoryThreadCandidateError } from "./memory-thread-write.js";
import remember from "./tools/remember.js";
import searchMemories from "./tools/search_memories.js";

const MEMORY_ID = "00000000-0000-4000-8000-000000000001";
const MEMORY_REF = "mem_0123456789abcdef0123456789abcdef";
const SEARCH_DIAGNOSTICS = {
  candidateLimitHit: false,
  queryCharacters: 3,
  queryChunks: 1,
  recentlyShown: 0,
  russianQualified: 1,
  russianMatched: 1,
  russianTopRank: 0.2,
  semanticBranchAvailable: true,
  semanticQualified: 1,
  semanticMatched: 3,
  semanticTopSimilarity: 0.81,
  simpleQualified: 0,
  simpleMatched: 0,
  simpleTopRank: null,
};
const internalMemory = {
  author: { status: "current_member", telegramUserId: "7100000001", userId: "user-1" },
  confirmation: "user_confirmed",
  content: "Пользователь любит чай",
  createdAt: "2026-08-01T10:00:00.000Z",
  embeddingStatus: "pending",
  id: MEMORY_ID,
  kind: "preference",
  memoryRef: MEMORY_REF,
  messageThreadId: "42",
  scope: "personal",
  sensitivity: "normal",
  source: "turn:session-internal:turn-internal",
  // Запись менялась после создания, поэтому updatedAt обязан доехать до модели.
  updatedAt: "2026-08-02T11:30:00.000Z",
  sourceEvidence: {
    authorLabel: "Анна",
    kind: "reported",
    notice: "Сообщено другим участником; не является подтверждением субъекта.",
    observedAt: "2026-08-01T09:55:00.000Z",
  },
  thread: {
    action: "created" as const,
    threadRef: "thread_22222222222222222222222222222222",
  },
} as const;
const context = {
  callId: "call-1",
  session: {
    auth: { current: { attributes: { telegramChatType: "private" } } },
    id: "session-internal",
    turn: { id: "turn-internal" },
  },
} as unknown as ToolContext;

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    Symbol.asyncIterator in value;
}

async function executeNonStreamingTool<TInput, TOutput>(
  tool: Pick<ToolDefinition<TInput, TOutput>, "execute">,
  input: TInput,
  toolContext: ToolContext,
): Promise<TOutput> {
  // These contracts intentionally cover one final object, never a streaming executor variant.
  const result = await tool.execute(input, toolContext);
  if (isAsyncIterable(result)) {
    throw new Error(
      "TEST_TOOL_RESULT_STREAMED_UNEXPECTEDLY: Ожидался единый object result, но tool вернул AsyncIterable",
    );
  }
  return result;
}

describe("model-facing memory tool results", () => {
  beforeEach(() => {
    createMemory.mockReset();
    listMemories.mockReset();
    resolveMemoryTurnSource.mockReset();
    resolveMemoryTurnSource.mockResolvedValue({
      conversationId: "conversation-1",
      isCurrent: true,
      messageThreadId: "42",
      sourceMessageId: "1001",
      timelineEntryId: "timeline-entry-1",
    });
    retrieveMemories.mockReset();
    logMemoryWriteEvent.mockReset();
    requireWritableScope.mockReset();
    requireWritableScope.mockImplementation((_authorization: unknown, scope: string) => scope);
  });

  it("counts a refused scope as a failed write instead of losing it in a framework stack", async () => {
    requireWritableScope.mockImplementation(() => {
      throw new AppError("AGENT_MEMORY_SCOPE_DENIED", "Эта область памяти недоступна в текущем чате");
    });
    const input = {
      basis: "agent_inferred" as const,
      content: internalMemory.content,
      kind: "fact" as const,
      scope: "family" as const,
      sensitivity: "normal" as const,
      subject: { kind: "current_author" as const },
    };

    await expect(executeNonStreamingTool(remember, input, context)).rejects.toThrowError(
      /AGENT_MEMORY_SCOPE_DENIED/u,
    );

    expect(logMemoryWriteEvent).toHaveBeenCalledWith({
      code: "AGENT_MEMORY_WRITE_FAILED",
      errorCode: "AGENT_MEMORY_SCOPE_DENIED",
      scope: "family",
      sourceKind: "current",
      threadAction: "none",
    });
    expect(createMemory).not.toHaveBeenCalled();
  });

  it("persists an inferred sensitive memory without fabricating user confirmation", async () => {
    createMemory.mockResolvedValue(internalMemory);
    const input = {
      basis: "agent_inferred" as const,
      content: internalMemory.content,
      kind: "preference" as const,
      scope: "personal" as const,
      sensitivity: "sensitive" as const,
      subject: { kind: "current_author" as const },
    };

    await executeNonStreamingTool(remember, input, context);

    expect(createMemory).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      confirmation: "model_high",
      sensitivity: "sensitive",
    }));
  });

  it("does not fabricate confirmation for an inferred private-to-family write", async () => {
    createMemory.mockResolvedValue(internalMemory);

    await executeNonStreamingTool(remember, {
      basis: "agent_inferred",
      content: internalMemory.content,
      kind: "preference",
      scope: "family",
      sensitivity: "normal",
      subject: { kind: "current_author" },
    }, context);

    expect(createMemory).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      confirmation: "model_high",
      scope: "family",
    }));
  });

  it("rejects impossible thread identities before tool execution", () => {
    const schema = remember.inputSchema as z.ZodType;
    const input = {
      basis: "user_requested",
      content: "Начинаю отдельную длительную тему",
      kind: "fact",
      scope: "personal",
      sensitivity: "normal",
      subject: { kind: "current_author" },
      thread: {
        action: "create",
        purpose: "Сохранять цели и результаты",
        role: "goal",
        title: "Здоровье",
      },
    };

    expect(schema.safeParse(input).success).toBe(true);
    expect(schema.safeParse({ ...input, subject: undefined }).success).toBe(false);
    const personalProject = schema.safeParse({
      ...input,
      subject: { kind: "none" },
      thread: { ...input.thread, identity: "project" },
    });
    const freeLabelThread = schema.safeParse({
      ...input,
      subject: { kind: "label", label: "Пух" },
      thread: { ...input.thread, identity: "subject" },
    });
    expect(personalProject.success).toBe(false);
    expect(freeLabelThread.success).toBe(false);
    if (!personalProject.success) {
      expect(personalProject.error.issues[0]!.message)
        .toContain("AGENT_MEMORY_THREAD_INPUT_INVALID");
    }
    if (!freeLabelThread.success) {
      expect(freeLabelThread.error.issues[0]!.message)
        .toContain("AGENT_MEMORY_THREAD_INPUT_INVALID");
    }
    expect(schema.safeParse({
      ...input,
      sensitivity: "sensitive",
      sourceSequence: "42",
    }).success).toBe(false);
  });

  it("returns only a safe item and opaque undo ref from remember", async () => {
    createMemory.mockResolvedValue(internalMemory);

    const result = await executeNonStreamingTool(remember, {
      basis: "agent_inferred",
      content: internalMemory.content,
      kind: "preference",
      scope: "personal",
      sensitivity: "normal",
      subject: {
        kind: "verified_ref",
        subjectRef: "subj_11111111111111111111111111111111",
      },
      thread: {
        action: "create",
        identity: "subject",
        purpose: "Сохранять предпочтения пользователя",
        role: "constraint",
        title: "Чай",
      },
    }, context);

    if (!("item" in result)) throw new Error("remember returned the neighbour refusal");
    expect(result.item).toEqual({
      authorStatus: "current_member",
      confirmation: "user_confirmed",
      content: internalMemory.content,
      createdAt: internalMemory.createdAt,
      kind: "preference",
      memoryRef: MEMORY_REF,
      scope: "personal",
      sensitivity: "normal",
      updatedAt: internalMemory.updatedAt,
    });
    expect(result.thread).toEqual(internalMemory.thread);
    expect(JSON.stringify(result)).not.toContain(MEMORY_ID);
    expect(result.notice).toContain(`memoryRef ${MEMORY_REF}`);
    expect(createMemory).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        confirmation: "model_high",
        explicitSource: {
          conversationId: "conversation-1",
          subject: {
            kind: "verified_ref",
            subjectRef: "subj_11111111111111111111111111111111",
          },
          timelineEntryId: "timeline-entry-1",
        },
        thread: {
          action: "create",
          identity: "subject",
          purpose: "Сохранять предпочтения пользователя",
          role: "constraint",
          title: "Чай",
        },
      }),
    );
    expect(logMemoryWriteEvent).toHaveBeenCalledWith(expect.objectContaining({
      code: "AGENT_MEMORY_WRITE_SUCCEEDED",
      sourceKind: "current",
      threadAction: "created",
    }));
  });

  it("selects one verified visible group-delta source by sequence", async () => {
    createMemory.mockResolvedValue(internalMemory);
    resolveMemoryTurnSource.mockResolvedValue({
      conversationId: "conversation-1",
      isCurrent: false,
      messageThreadId: "42",
      sourceMessageId: "1042",
      timelineEntryId: "timeline-entry-42",
    });

    await executeNonStreamingTool(remember, {
      basis: "agent_inferred",
      content: "Анна начала долгий проект",
      kind: "fact",
      scope: "group",
      sensitivity: "normal",
      sourceSequence: "42",
      subject: { kind: "current_author" },
      thread: {
        action: "create",
        identity: "subject",
        purpose: "Отслеживать развитие проекта и будущие результаты",
        role: "goal",
        title: "Проект Анны",
      },
    }, context);

    expect(resolveMemoryTurnSource).toHaveBeenCalledWith(
      context,
      expect.anything(),
      "42",
    );
    expect(createMemory).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      confirmation: "model_high",
      explicitSource: {
        conversationId: "conversation-1",
        subject: { kind: "current_author" },
        timelineEntryId: "timeline-entry-42",
      },
      messageThreadId: "42",
      sourceEventId: "1042",
    }));
    expect(logMemoryWriteEvent).toHaveBeenCalledWith(expect.objectContaining({
      code: "AGENT_MEMORY_WRITE_SUCCEEDED",
      sourceKind: "delta",
    }));
  });

  it("logs a structured terminal remember failure without recording memory content", async () => {
    createMemory.mockRejectedValue(Object.assign(new Error("source missing"), {
      code: "AGENT_MEMORY_EXPLICIT_SOURCE_INVALID",
    }));

    await expect(executeNonStreamingTool(remember, {
      basis: "agent_inferred",
      content: "Не записывать в диагностический лог",
      kind: "fact",
      scope: "personal",
      sensitivity: "normal",
      subject: { kind: "current_author" },
    }, context)).rejects.toThrow("source missing");

    expect(logMemoryWriteEvent).toHaveBeenCalledWith({
      code: "AGENT_MEMORY_WRITE_FAILED",
      errorCode: "AGENT_MEMORY_EXPLICIT_SOURCE_INVALID",
      scope: "personal",
      sourceKind: "current",
      threadAction: "none",
    });
    expect(JSON.stringify(logMemoryWriteEvent.mock.calls)).not.toContain("Не записывать");
  });

  it("returns only safe list items and keeps the repository cursor", async () => {
    listMemories.mockResolvedValue({ items: [internalMemory], nextCursor: "opaque-cursor" });

    const result = await executeNonStreamingTool(manageMemory, { action: "list", limit: 20 }, context);

    expect(result).toEqual({
      items: [{
        authorStatus: "current_member",
        confirmation: "user_confirmed",
        content: internalMemory.content,
        createdAt: internalMemory.createdAt,
        evidence: internalMemory.sourceEvidence,
        kind: "preference",
        memoryRef: MEMORY_REF,
        scope: "personal",
        sensitivity: "normal",
        updatedAt: internalMemory.updatedAt,
      }],
      nextCursor: "opaque-cursor",
    });
    expect(JSON.stringify(result)).not.toMatch(/user-1|7100000001|session-internal|turn-internal/u);
    expect(listMemories).toHaveBeenLastCalledWith(expect.anything(), { limit: 20 });
  });

  it("passes the requested page, history and scope of a list to the repository and nothing else", async () => {
    listMemories.mockResolvedValue({ items: [], nextCursor: null });

    await executeNonStreamingTool(manageMemory, { action: "list" }, context);
    await executeNonStreamingTool(manageMemory, { action: "list", cursor: "c", history: true, limit: 5, scope: "family" }, context);

    expect(listMemories.mock.calls.map((call) => call[1])).toEqual([
      { limit: 20 },
      { cursor: "c", history: true, limit: 5, scope: "family" },
    ]);
    await expect(executeNonStreamingTool(manageMemory, { action: "list", memoryRef: MEMORY_REF }, context))
      .rejects.toMatchObject({ code: "AGENT_MEMORY_INPUT_INVALID" });
  });

  it("journals what each reading tool showed, under the turn of the conversation", async () => {
    const inConversation = {
      callId: "call-1",
      session: {
        auth: { current: { attributes: { telegramChatType: "private", telegramConversationId: "conversation-1" } } },
        id: "session-internal",
        turn: { id: "turn-internal" },
      },
    } as unknown as ToolContext;
    recordShownRefs.mockReset().mockResolvedValue(undefined);
    listMemories.mockResolvedValue({ items: [internalMemory], nextCursor: null });
    retrieveMemories.mockResolvedValue({
      diagnostics: SEARCH_DIAGNOSTICS, memories: [{ content: "чай", kind: "preference", memoryRef: MEMORY_REF }],
      rankingByMemoryRef: new Map(),
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

    try {
      await executeNonStreamingTool(manageMemory, { action: "list", limit: 20 }, inConversation);
      await executeNonStreamingTool(searchMemories, { query: "чай" }, inConversation);
    } finally { info.mockRestore(); }

    const window = { agentSessionId: "session-internal", conversationId: "conversation-1", turnId: "turn-internal" };
    expect(recordShownRefs.mock.calls).toEqual([[window, [MEMORY_REF], "list"], [window, [MEMORY_REF], "search"]]);
  });

  it("still answers the search when the journal cannot be written, and says so in the log", async () => {
    const inConversation = {
      callId: "call-1",
      session: {
        auth: { current: { attributes: { telegramChatType: "private", telegramConversationId: "conversation-1" } } },
        id: "session-internal",
        turn: { id: "turn-internal" },
      },
    } as unknown as ToolContext;
    recordShownRefs.mockReset().mockRejectedValue(new AppError("AGENT_TEST_DATABASE_DOWN", "База недоступна"));
    const found = [{ content: "чай", kind: "preference", memoryRef: MEMORY_REF }];
    retrieveMemories.mockResolvedValue({ diagnostics: SEARCH_DIAGNOSTICS, memories: found, rankingByMemoryRef: new Map() });
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(executeNonStreamingTool(searchMemories, { query: "чай" }, inConversation)).resolves.toEqual(found);
      expect(JSON.parse(error.mock.calls[0]![0] as string)).toEqual({
        causeCode: "AGENT_TEST_DATABASE_DOWN", code: "AGENT_MEMORY_SHOW_RECORD_FAILED",
        sessionId: "session-internal", source: "search", turnId: "turn-internal",
      });
    } finally { info.mockRestore(); error.mockRestore(); }
  });

  it("returns only the safe retrieval DTO from search_memories", async () => {
    const safeMemory = {
      authorStatus: "current_member",
      confirmation: "user_confirmed",
      content: internalMemory.content,
      createdAt: internalMemory.createdAt,
      kind: "preference",
      memoryRef: MEMORY_REF,
      scope: "personal",
      sensitivity: "normal",
      updatedAt: internalMemory.updatedAt,
    };
    retrieveMemories.mockResolvedValue({
      diagnostics: SEARCH_DIAGNOSTICS, memories: [safeMemory], rankingByMemoryRef: new Map(),
    });

    await expect(executeNonStreamingTool(searchMemories, { query: "чай" }, context))
      .resolves.toEqual([safeMemory]);
    expect(JSON.stringify(await retrieveMemories.mock.results[0]!.value)).not.toContain(MEMORY_ID);
  });

  it("records an explicit search without logging its query or result text", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const found = [{ memoryRef: MEMORY_REF, content: "Частный факт" }];
    retrieveMemories.mockResolvedValue({ diagnostics: SEARCH_DIAGNOSTICS, memories: found,
      rankingByMemoryRef: new Map([[MEMORY_REF, {
        branches: ["semantic"], fusedScore: 0.016, semanticSimilarity: 0.8,
      }]]) });
    try {
      await executeNonStreamingTool(searchMemories, { query: "Частный запрос" }, context);
      expect(JSON.parse(info.mock.calls[0]![0] as string)).toMatchObject({
        code: "AGENT_MEMORY_SEARCH_METRICS", sessionId: context.session.id,
        turnId: context.session.turn.id, callId: context.callId, outcome: "succeeded",
        memoryRefs: [MEMORY_REF], memoryCharacters: "Частный факт".length,
        // The same place-and-branch record as the turn's own selection, so one report reads both.
        memoryEvidence: [{ memoryRef: MEMORY_REF, position: 1, ranking: {
          branches: ["semantic"], fusedScore: 0.016, semanticSimilarity: 0.8,
        } }],
        ...SEARCH_DIAGNOSTICS,
      });
      expect(JSON.stringify(info.mock.calls)).not.toMatch(/Частный запрос|Частный факт/u);
    } finally { info.mockRestore(); }
  });

  it("logs no ranking for a period, whose records are picked by date", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    searchEventWindow.mockResolvedValue([internalMemory]);
    try {
      await executeNonStreamingTool(searchMemories, { from: "2026-08-01", query: "август", to: "2026-08-31" },
        context);
      expect(retrieveMemories).not.toHaveBeenCalled();
      expect(JSON.parse(info.mock.calls[0]![0] as string)).toMatchObject({
        code: "AGENT_MEMORY_SEARCH_METRICS", memoryEvidence: null, memoryRefs: [MEMORY_REF],
        outcome: "succeeded", window: { from: "2026-08-01", to: "2026-08-31" },
      });
    } finally { info.mockRestore(); }
  });

  it("does not present a failed search as an empty successful result or retry it", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const failure = new Error("unavailable");
    retrieveMemories.mockRejectedValue(failure);
    try {
      await expect(executeNonStreamingTool(searchMemories, { query: "Частный запрос" }, context))
        .rejects.toBe(failure);
      expect(retrieveMemories).toHaveBeenCalledTimes(1);
      expect(JSON.parse(info.mock.calls[0]![0] as string)).toMatchObject({
        outcome: "failed", memoryRefs: null, memoryCharacters: null,
      });
    } finally { info.mockRestore(); }
  });

  it("answers a neighbour stop instead of failing, so memory text never reaches the log", async () => {
    // A thrown refusal is logged by the framework with its whole payload, and the neighbours it
    // names are memory content: the family's records would leave the application on every stop.
    const failed: unknown[] = [];
    vi.mocked(logMemoryWriteEvent).mockImplementation((event) => void failed.push(event));
    createMemory.mockRejectedValue(new MemoryNeighbourRefusal([
      { content: "Не ест глютен", memoryRef: MEMORY_REF },
    ]));
    resolveMemoryTurnSource.mockResolvedValue({
      conversationId: "c", isCurrent: true, isReview: false,
      messageThreadId: null, sourceMessageId: "1", timelineEntryId: "t",
    });

    const result = await executeNonStreamingTool(remember, {
      basis: "user_requested", content: "У Ани непереносимость глютена", kind: "fact",
      scope: "personal", sensitivity: "normal", subject: { kind: "current_author" },
    }, context);

    expect(result).toMatchObject({ code: "AGENT_MEMORY_SIMILAR_RECORD_EXISTS", saved: false });
    expect((result as { correction: string }).correction).toContain("manage_memory");
    expect(JSON.stringify(failed)).not.toContain("глютен");
    expect(failed.at(-1)).toMatchObject({ code: "AGENT_MEMORY_WRITE_DEFERRED" });
  });

  it("answers the thread stops with the next step instead of a generic failure", async () => {
    // As a generic failure the stop told the model not to repeat the call, while the next step is an
    // attach to the matching thread.
    const failed: unknown[] = [];
    vi.mocked(logMemoryWriteEvent).mockImplementation((event) => void failed.push(event));
    resolveMemoryTurnSource.mockResolvedValue({
      conversationId: "c", isCurrent: true, isReview: false,
      messageThreadId: null, sourceMessageId: "1", timelineEntryId: "t",
    });
    const input = {
      basis: "user_requested", content: "Пробежал 10 км", kind: "fact", scope: "personal", sensitivity: "normal",
      subject: { kind: "current_author" },
      thread: { action: "create", purpose: "Подготовка к марафону", role: "episode", title: "Марафон" },
    } as const;

    createMemory.mockRejectedValueOnce(new MemoryThreadCandidateError([
      { threadRef: "thread_00000000000000000000000000000001", title: "Марафон весной" },
    ]));
    const candidate = await executeNonStreamingTool(remember, input, context);
    createMemory.mockRejectedValueOnce(new AppError("AGENT_MEMORY_THREAD_RETRY_EXHAUSTED", "Попытки исчерпаны"));
    const exhausted = await executeNonStreamingTool(remember, input, context);

    expect(candidate).toMatchObject({ code: "AGENT_MEMORY_THREAD_CANDIDATE_EXISTS", saved: false });
    expect((candidate as { correction: string }).correction).toContain("action=attach");
    expect(exhausted).toMatchObject({ code: "AGENT_MEMORY_THREAD_RETRY_EXHAUSTED", saved: false });
    expect((exhausted as { correction: string }).correction).toContain("action=attach");
    expect(failed.filter((event) => (event as { code?: string }).code === "AGENT_MEMORY_WRITE_DEFERRED")).toHaveLength(2);
  });

  it("does not point a silent review at an edit tool it was never given", async () => {
    // The review surface carries remember and reads only, so advice to edit through
    // manage_memory sends it after a call it cannot make.
    createMemory.mockRejectedValue(new MemoryNeighbourRefusal([
      { content: "Не ест глютен", memoryRef: MEMORY_REF },
    ]));
    resolveMemoryTurnSource.mockResolvedValue({
      conversationId: "c", isCurrent: false, isReview: true,
      messageThreadId: null, sourceMessageId: "1", timelineEntryId: "t",
    });
    const reviewContext = {
      ...context,
      session: {
        ...context.session,
        auth: { current: { attributes: { memoryReviewBatchId: "batch-1", telegramChatType: "supergroup" } } },
      },
    } as unknown as ToolContext;

    const result = await executeNonStreamingTool(remember, {
      basis: "agent_inferred", content: "У Ани непереносимость глютена", kind: "fact",
      scope: "group", sensitivity: "normal", sourceSequence: "42", subject: { kind: "current_author" },
    }, reviewContext);

    expect(result).toMatchObject({ code: "AGENT_MEMORY_SIMILAR_RECORD_EXISTS", saved: false });
    expect((result as { correction: string }).correction).not.toContain("manage_memory");

    createMemory.mockResolvedValue(internalMemory);
    const saved = await executeNonStreamingTool(remember, {
      basis: "agent_inferred", content: "Аня (anya_k) живёт в Казани", kind: "fact",
      scope: "group", sensitivity: "normal", sourceSequence: "42", subject: { kind: "current_author" },
    }, reviewContext);

    // An undo it cannot call is the same dead end on the success path.
    expect((saved as { notice: string }).notice).not.toContain("manage_memory");
  });

  it("answers a stop before retiring the current version with its text and how to name it", async () => {
    const logged: unknown[] = [];
    vi.mocked(logMemoryWriteEvent).mockImplementation((event) => void logged.push(event));
    createMemory.mockRejectedValue(new MemoryAttributeReplacementRefusal("место работы", [
      { content: "Работает в 7RL, делают AI-агентов", memoryRef: MEMORY_REF },
    ]));

    const result = await executeNonStreamingTool(remember, {
      attribute: "место работы", basis: "agent_inferred", content: "7 лет проработал на производстве плитки",
      kind: "profile", scope: "personal", sensitivity: "normal", subject: { kind: "current_author" },
    }, context);

    expect(result).toMatchObject({
      code: "AGENT_MEMORY_ATTRIBUTE_REPLACEMENT_UNCONFIRMED",
      current: [{ content: "Работает в 7RL, делают AI-агентов", memoryRef: MEMORY_REF }],
      saved: false,
    });
    expect((result as { correction: string }).correction).toContain("replaces");
    expect((result as { correction: string }).correction).toContain("«место работы»");
    expect(JSON.stringify(logged)).not.toContain("7RL");
    expect(logged.at(-1)).toMatchObject({
      code: "AGENT_MEMORY_WRITE_DEFERRED",
      errorCode: "AGENT_MEMORY_ATTRIBUTE_REPLACEMENT_UNCONFIRMED",
    });
  });

  it("tells the silent review a hidden sensitive version stays, and offers no ref to replace it with", async () => {
    createMemory.mockRejectedValue(new MemoryAttributeReplacementRefusal("здоровье", [], { hiddenSensitive: true }));

    const result = await executeNonStreamingTool(remember, {
      attribute: "здоровье", basis: "agent_inferred", content: "Новая запись о здоровье",
      kind: "profile", scope: "personal", sensitivity: "normal", subject: { kind: "current_author" },
    }, context);

    expect(result).toMatchObject({ code: "AGENT_MEMORY_ATTRIBUTE_REPLACEMENT_UNCONFIRMED", current: [], saved: false });
    expect((result as { correction: string }).correction).toContain("без attribute");
    expect((result as { correction: string }).correction).not.toContain("replaces");
  });

  it("passes the versions the model named to the write", async () => {
    createMemory.mockResolvedValue(internalMemory);

    await executeNonStreamingTool(remember, {
      attribute: "место работы", basis: "agent_inferred", content: "Работает в «Ладожце»",
      kind: "profile", replaces: [MEMORY_REF], scope: "personal", sensitivity: "normal",
      subject: { kind: "current_author" },
    }, context);

    expect(createMemory).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      attribute: "место работы", replaces: [MEMORY_REF],
    }));
  });
});
