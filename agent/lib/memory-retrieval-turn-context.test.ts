/**
 * The automatic selection of one turn: what reaches the model when it should stay silent.
 *
 * Constructs covered:
 * - A message that asks memory nothing is not searched and offers no records, saying so in diagnostics.
 * - A message with any word outside small talk is searched as before.
 * - A file sent without a caption is not searched: the placeholder text is not the person's words.
 * - Nor is the application's notice that stands in for an API key the owner sent; the owner's words
 *   that joined it in one burst still are.
 * - Borrowed conversation is searched with, but never makes small talk searchable.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { MEMORY_EMBEDDING_DIMENSIONS } from "./memory-config.js";
import type { MemoryAuthorization } from "./memory-context.js";
import type { ReferencedMemoryItem } from "./memory-record.js";
import { memoryRetrievalRepository } from "./memory-retrieval-repository.js";
import type { MemoryRetrievalBranchDiagnostics } from "./memory-retrieval-ranking.js";
import { retrieveMemoryTurnContext } from "./memory-retrieval.js";
import { memoryThreadBriefRepository } from "./memory-thread-brief-repository.js";
import { apiKeyDeliveredModelText, CAPTIONLESS_ATTACHMENT_MODEL_TEXT } from "./telegram-model-placeholders.js";

vi.mock("./memory-embedding-client.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./memory-embedding-client.js")>(),
  embedMemoryQueryChunks: vi.fn(async () => [Array.from({ length: MEMORY_EMBEDDING_DIMENSIONS }, () => 0.1)]),
}));
// The records here stand for search results with no database behind them, and none is about a person.
vi.mock("./memory-source-message.js", () => ({
  withSourceMessages: vi.fn(async (_auth: unknown, memories: readonly unknown[]) => [...memories]),
}));
vi.mock("./memory-subject-person.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./memory-subject-person.js")>(),
  loadMemorySubjectPeople: vi.fn(async () => new Map()),
}));

const auth: MemoryAuthorization = {
  familyId: "family-1",
  groupId: "group-1",
  role: "member",
  scopes: ["group"],
  telegramActorId: "actor-1",
  telegramActorKind: "telegram_user",
  telegramUserId: "actor-1",
  userId: null,
};

const record: ReferencedMemoryItem = {
  attribute: null,
  author: { status: "current_member", telegramUserId: "actor-2", userId: null },
  confirmation: "user_confirmed",
  content: "Участники чата в шутку называют его чатом каблуков",
  createdAt: "2026-09-01T10:00:00.000Z",
  embeddingStatus: "indexed",
  id: "claim-1",
  kind: "fact",
  memoryRef: "mem_0123456789abcdef0123456789abcdef",
  messageThreadId: null,
  occurredOn: null,
  scope: "group",
  sensitivity: "normal",
  source: "test:turn-context",
  updatedAt: "2026-09-01T10:00:00.000Z",
};

function search(overrides: Partial<MemoryRetrievalBranchDiagnostics>) {
  const diagnostics: MemoryRetrievalBranchDiagnostics = {
    candidateLimitHit: false, recentlyShown: 0,
    russianMatched: 0, russianQualified: 0, russianTopRank: null,
    semanticMatched: 40, semanticQualified: 12, semanticTopSimilarity: 0.815,
    simpleMatched: 0, simpleQualified: 0, simpleTopRank: null,
    ...overrides,
  };
  vi.spyOn(memoryRetrievalRepository, "searchAuthorized").mockResolvedValue({
    diagnostics,
    results: [{
      evidence: { russianMorphologyRank: null, semanticSimilarity: 0.815, simpleLexicalRank: null },
      exactDuplicateIdentity: "group",
      subjectLabel: null,
      subjectPerson: null,
      memory: record,
      score: 0.016,
    }],
  });
}

afterEach(() => vi.restoreAllMocks());

describe("retrieveMemoryTurnContext", () => {
  it("searches with the borrowed conversation, while the person's own words decide silence and dates", async () => {
    search({ russianMatched: 3, russianTopRank: 0.1 });
    vi.spyOn(memoryThreadBriefRepository, "activate").mockResolvedValue({ threads: [], totalCharacters: 0 });

    await retrieveMemoryTurnContext(auth, "Кинь ссылку на эти скилы", null, "вчера обсуждали скилл pohuy");

    // Searched by the person's own words and once more with what they point at.
    const searchTexts = vi.mocked(memoryRetrievalRepository.searchAuthorized).mock.calls.map((call) => call[1]);
    expect(searchTexts).toHaveLength(2);
    expect(searchTexts[0]).not.toContain("скилл pohuy");
    expect(searchTexts[1]).toContain("Кинь ссылку на эти скилы");
    expect(searchTexts[1]).toContain("скилл pohuy");

    vi.mocked(memoryRetrievalRepository.searchAuthorized).mockClear();
    const silent = await retrieveMemoryTurnContext(auth, "ахаха", null, "вчера обсуждали скилл pohuy");
    expect(silent.diagnostics.abstained).toBe(true);
    expect(memoryRetrievalRepository.searchAuthorized).not.toHaveBeenCalled();
  });

  it("does not search memory for a message that asks it nothing", async () => {
    const searchSpy = vi.spyOn(memoryRetrievalRepository, "searchAuthorized");
    const activate = vi.spyOn(memoryThreadBriefRepository, "activate");

    const context = await retrieveMemoryTurnContext(auth, "Осинара, спасибо, понял");

    // 08.10 golden set: 88 of 153 live turns needed no memory and every one got 11.8 records.
    expect(searchSpy).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(context.memories).toEqual([]);
    expect(context.offered.claimIdByMemoryRef.size).toBe(0);
    expect(context.diagnostics.abstained).toBe(true);
  });

  it("does not search memory with the placeholder of a file sent without a caption", async () => {
    // 2026-10-09..16: the placeholder went to the search twice and brought eight records each time.
    const searchSpy = vi.spyOn(memoryRetrievalRepository, "searchAuthorized");
    const activate = vi.spyOn(memoryThreadBriefRepository, "activate");

    const context = await retrieveMemoryTurnContext(auth, CAPTIONLESS_ATTACHMENT_MODEL_TEXT);

    expect(searchSpy).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(context.memories).toEqual([]);
    expect(context.diagnostics.abstained).toBe(true);
  });

  it.each([true, false])("does not search memory with the notice that stands in for an API key (applied: %s)", async (applied) => {
    const searchSpy = vi.spyOn(memoryRetrievalRepository, "searchAuthorized");
    const notice = apiKeyDeliveredModelText({
      applied, name: "groq", variables: { apiKey: "GROQ_API_KEY", baseUrl: "GROQ_BASE_URL" },
    });

    const context = await retrieveMemoryTurnContext(auth, notice);

    expect(searchSpy).not.toHaveBeenCalled();
    expect(context.diagnostics.abstained).toBe(true);
  });

  it("searches the owner's own words that joined the API key notice in one burst", async () => {
    search({ russianMatched: 3, russianTopRank: 0.1 });
    vi.spyOn(memoryThreadBriefRepository, "activate").mockResolvedValue({ threads: [], totalCharacters: 0 });
    const notice = apiKeyDeliveredModelText({
      applied: true, name: "groq", variables: { apiKey: "GROQ_API_KEY", baseUrl: "GROQ_BASE_URL" },
    });

    const context = await retrieveMemoryTurnContext(auth, `${notice}\n\nа теперь расшифруй это видео целиком`);

    expect(context.diagnostics.abstained).toBe(false);
    const searched = vi.mocked(memoryRetrievalRepository.searchAuthorized).mock.calls.map((call) => call[1]);
    expect(searched).toEqual(["а теперь расшифруй это видео целиком"]);
  });

  it("stays silent when only small talk joined the API key notice", async () => {
    const searchSpy = vi.spyOn(memoryRetrievalRepository, "searchAuthorized");
    const notice = apiKeyDeliveredModelText({
      applied: true, name: "groq", variables: { apiKey: "GROQ_API_KEY", baseUrl: "GROQ_BASE_URL" },
    });

    const context = await retrieveMemoryTurnContext(auth, `${notice}\n\nспасибо`);

    expect(searchSpy).not.toHaveBeenCalled();
    expect(context.diagnostics.abstained).toBe(true);
  });

  it.each(["[стикер 😂 из набора «Cats»]", "[GIF 0:03]", "[видео 0:15]"])(
    "does not search memory with the media placeholder %s",
    async (placeholder) => {
      const searchSpy = vi.spyOn(memoryRetrievalRepository, "searchAuthorized");

      const context = await retrieveMemoryTurnContext(auth, placeholder);

      expect(searchSpy).not.toHaveBeenCalled();
      expect(context.diagnostics.abstained).toBe(true);
    },
  );

  it("searches as before once the message holds a word outside small talk", async () => {
    search({ russianMatched: 3, russianTopRank: 0.1 });
    vi.spyOn(memoryThreadBriefRepository, "activate").mockResolvedValue({ threads: [], totalCharacters: 0 });

    const context = await retrieveMemoryTurnContext(auth, "спасибо, а как называют этот чат?");

    expect(context.memories.map((memory) => "memoryRef" in memory ? memory.memoryRef : null))
      .toEqual([record.memoryRef]);
    expect(context.diagnostics.abstained).toBe(false);
  });
});
