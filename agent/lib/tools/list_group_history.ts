/**
 * Tool for the current verified Telegram group timeline.
 *
 * Export:
 * - `list_group_history`: bounded pagination and search without a model-selectable group scope.
 */
import { defineTool } from "../../runtime/tool.js";
import { z } from "zod";

import { isoDateTimeWithOffset } from "../model-facing-datetime.js";
import { searchTelegramGroupHistory } from "../telegram-group-history.js";
import { telegramGroupJournalRepository } from "../telegram-group-journal-repository.js";

const POSITIVE_BIGINT = z.string().regex(/^[1-9]\d*$/u);

export default defineTool({
  // Repeating it after a crash is safe: it only reads.
  replaySafe: true,
  description: [
    "Reads the saved history of the whole current verified Telegram group, including other forum topics; the group ID and scope come from the authorization and are not passed.",
    "The result contains records in chronological order, nextBeforeSequence for the next page and total, the exact number of all records the filters match; without filters the latest messages are returned.",
    "To answer how many times or how much, read total and pass limit 1: do not count the records of a page.",
    "threadOf with the number of any message returns the whole discussion that grew from one first message, and threadRoot names that message; it combines with the other filters.",
    "view \"topics\" sums up a period instead of returning messages: how many messages each day had and the discussions with the most messages, each with its first message; it needs from and to up to 31 days apart and takes only limit besides them.",
    "query finds messages that hold every word of it, in any order: a word also matches in another form, in the other alphabet (похуй and pohuy) or keyboard layout, or with a small typo in a long word. It is not a semantic search and finds no synonyms: use names and distinctive words, up to eight.",
    "participant requires an exact username without @; sequenceFrom and sequenceTo are inclusive, beforeSequence is exclusive, from and to are inclusive.",
    "limit from 1 to 100 applies after all filters; filters set together are combined with AND.",
    "Make only one call per model step, wait for and check its result before the next call: several parallel checks cannot be matched by the order of answers.",
    "Examples: the last 3: {\"limit\":3}; a search by words: {\"query\":\"кондиционер ремонт\",\"limit\":20}; a participant: {\"participant\":\"nyxandro\",\"limit\":20}; the next page: {\"beforeSequence\":\"320\",\"limit\":3}; a range: {\"sequenceFrom\":\"310\",\"sequenceTo\":\"315\"}; time: {\"from\":\"2026-07-31T19:00:00+03:00\",\"to\":\"2026-07-31T21:00:00+03:00\"}; how many messages mention it: {\"query\":\"кондиционер\",\"limit\":1}; a whole discussion: {\"threadOf\":\"315\",\"limit\":100}; what a week was about: {\"view\":\"topics\",\"from\":\"2026-07-24T00:00:00+03:00\",\"to\":\"2026-07-31T00:00:00+03:00\"}.",
  ].join(" "),
  inputSchema: z.object({
    beforeSequence: POSITIVE_BIGINT.describe(
      "An exclusive upper bound: return records with a sequence strictly less than the given one. For the next page pass nextBeforeSequence of the previous result.",
    ).optional(),
    from: isoDateTimeWithOffset(
      "The lower bound of sentAt, inclusive. Pass an ISO 8601 datetime with the chat's UTC offset, for example 2026-07-31T19:00:00+03:00.",
    ).optional(),
    limit: z.number().int().min(1).max(100).describe(
      "The number of most recent matching records after all filters, from 1 to 100. Default 25. With view \"topics\", the number of discussions, 15 by default.",
    ).optional(),
    participant: z.string().trim().min(1).max(200).describe(
      "The participant's exact username without the @ sign. Does not include the agent's answers or similar names and does no fuzzy search.",
    ).optional(),
    query: z.string().trim().min(1).max(500).describe(
      "Words that every returned message holds, in any order, up to eight; a word also matches in another form, in the other alphabet or keyboard layout, or with a small typo in a long word. Words of one or two letters count only when the query has no longer word. Finds no synonyms and nothing by meaning.",
    ).optional(),
    sequenceFrom: POSITIVE_BIGINT.describe(
      "The lower bound of the model-visible sequence, inclusive; for example 310 includes #310.",
    ).optional(),
    sequenceTo: POSITIVE_BIGINT.describe(
      "The upper bound of the model-visible sequence, inclusive; for example 315 includes #315.",
    ).optional(),
    threadOf: POSITIVE_BIGINT.describe(
      "The number of any message of a discussion without #: only the messages of that whole discussion are returned.",
    ).optional(),
    to: isoDateTimeWithOffset(
      "The upper bound of sentAt, inclusive. Pass an ISO 8601 datetime with the chat's UTC offset, for example 2026-07-31T21:00:00+03:00.",
    ).optional(),
    view: z.enum(["messages", "topics"]).describe(
      "messages (the default) returns records; topics sums up the discussions between from and to.",
    ).optional(),
  }).strict(),
  async execute(input, ctx) {
    return await searchTelegramGroupHistory(
      telegramGroupJournalRepository,
      input,
      ctx,
    );
  },
});
