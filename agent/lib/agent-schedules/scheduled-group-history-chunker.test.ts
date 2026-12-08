/**
 * Scheduled external-group history chunking tests.
 *
 * Constructs covered:
 * - Every retained entry remains in chronological order across bounded model chunks.
 * - Oversized message content is split into explicit parts without truncation.
 * - Escaped model serialization stays bounded without splitting Unicode surrogate pairs.
 * - Snapshot entry limits fail closed instead of returning a partial week.
 * - Merging stored parts gives back the snapshot's own messages; a broken part sequence fails closed.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  chunkScheduledGroupHistory,
  mergeScheduledGroupHistoryParts,
  serializeScheduledGroupHistoryChunk,
  type ScheduledGroupHistoryEntry,
} from "./scheduled-group-history-chunker.js";

const MODEL_CHUNK_MAX_CHARACTERS = 9_000;

function entry(sequence: number, content: string | null = `Сообщение ${sequence}`): ScheduledGroupHistoryEntry {
  return {
    actor: "user",
    content,
    displayName: "Участник",
    kind: "text",
    replyToSequence: null,
    sentAt: "2026-08-09T10:00:00.000Z",
    sequence: String(sequence),
    username: "member",
  };
}

describe("scheduled group history chunker", () => {
  it("preserves chronology across entry-bounded chunks", () => {
    const chunks = chunkScheduledGroupHistory(
      Array.from({ length: 51 }, (_, index) => entry(index + 1)),
    );

    expect(chunks).toHaveLength(2);
    expect(chunks.flat().map((item) => item.sequence)).toEqual(
      Array.from({ length: 51 }, (_, index) => String(index + 1)),
    );
  });

  it("splits one oversized message without dropping content", () => {
    const content = "я".repeat(20_000);
    const chunks = chunkScheduledGroupHistory([entry(1, content)]);
    const parts = chunks.flat();

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((item) => item.content).join("")).toBe(content);
    expect(parts.map((item) => item.contentPart)).toEqual(
      parts.map((_item, index) => ({ index: index + 1, total: parts.length })),
    );
  });

  it("bounds exact escaped model serialization and preserves Unicode content losslessly", () => {
    const content = `${"\\\"<&\u0000".repeat(2_000)}${"😀".repeat(5_000)}`;
    const chunks = chunkScheduledGroupHistory([entry(1, content)]);
    const parts = chunks.flat();

    expect(parts.map((item) => item.content).join("")).toBe(content);
    for (const chunk of chunks) {
      expect(serializeScheduledGroupHistoryChunk(chunk).length)
        .toBeLessThanOrEqual(MODEL_CHUNK_MAX_CHARACTERS);
    }
    for (const part of parts) {
      const value = part.content!;
      const first = value.charCodeAt(0);
      const last = value.charCodeAt(value.length - 1);
      expect(first >= 0xDC00 && first <= 0xDFFF).toBe(false);
      expect(last >= 0xD800 && last <= 0xDBFF).toBe(false);
    }
  });

  it("takes a busy group's day whole: the peak seen in a live group was 2278 messages", () => {
    const chunks = chunkScheduledGroupHistory(Array.from({ length: 2_278 }, (_, index) => entry(index + 1)));
    expect(chunks.flat()).toHaveLength(2_278);
  });

  it("merging the chunked parts gives back every message exactly", () => {
    // Long contents force splits across chunk boundaries, with escapes and surrogate pairs inside.
    const content = fc.oneof(
      fc.constant(null),
      fc.string({ maxLength: 40, unit: "grapheme" }),
      fc.tuple(fc.constantFrom("я", "😀", "\\\"<&", "a\n"), fc.integer({ max: 12_000, min: 2_000 }))
        .map(([unit, count]) => unit.repeat(count)),
    );
    fc.assert(
      fc.property(fc.array(content, { maxLength: 6 }), (contents) => {
        const entries = contents.map((value, index) => entry(index + 1, value));
        expect(mergeScheduledGroupHistoryParts(chunkScheduledGroupHistory(entries).flat())).toEqual(entries);
      }),
      { examples: [[[]], [[null]], [["😀".repeat(9_000)]], [["", "я".repeat(20_000), null]]] },
    );
  });

  it("refuses a snapshot whose long message lost a part", () => {
    const parts = chunkScheduledGroupHistory([entry(1, "я".repeat(20_000)), entry(2)]).flat();
    const withoutSecondPart = parts.filter((part) => part.contentPart?.index !== 2);

    expect(() => mergeScheduledGroupHistoryParts(withoutSecondPart))
      .toThrowError(/AGENT_SCHEDULE_HISTORY_SNAPSHOT_INVALID/u);
    expect(() => mergeScheduledGroupHistoryParts(parts.slice(0, 1)))
      .toThrowError(/AGENT_SCHEDULE_HISTORY_SNAPSHOT_INVALID/u);
  });

  it("rejects more entries than the retained snapshot contract permits", () => {
    expect(() => chunkScheduledGroupHistory(
      Array.from({ length: 10_001 }, (_, index) => entry(index + 1)),
    )).toThrowError(/AGENT_SCHEDULE_HISTORY_SNAPSHOT_TOO_LARGE/u);
  });
});
