/**
 * The message of the current group a memory record was taken from (#640).
 *
 * Exports:
 * - `withSourceMessages`: the same records, each with the number of its message where the group's
 *   journal still holds it.
 *
 * Key construct:
 * - "We discussed it" comes from memory more often than from the history, and a person can check it only
 *   by the message itself. The model gets the timeline number, `#4415`, never Telegram's own, and only
 *   for messages of the group it is answering in: a record of another chat stays without one.
 */
import { database } from "./database.js";
import type { MemoryAuthorization } from "./memory-context.js";
import type { ModelMemory } from "./model-memory.js";

export async function withSourceMessages(
  auth: Pick<MemoryAuthorization, "groupId">,
  memories: readonly ModelMemory[],
): Promise<ModelMemory[]> {
  if (auth.groupId === null || memories.length === 0) return [...memories];
  const result = await database().query<{ memory_ref: string; number: string }>(
    `SELECT DISTINCT ON (ref.memory_ref) ref.memory_ref, message.sequence_id::text AS number
       FROM memory_item_refs ref
       JOIN claim_evidence evidence ON evidence.claim_id = ref.memory_item_id
       JOIN telegram_group_messages message ON message.id = evidence.timeline_entry_id
      WHERE ref.memory_ref = ANY($1::text[]) AND message.group_id = $2
      ORDER BY ref.memory_ref, (evidence.evidence_role = 'primary') DESC, message.sequence_id DESC`,
    [memories.map((memory) => memory.memoryRef), auth.groupId],
  );
  const numbers = new Map(result.rows.map((row) => [row.memory_ref, row.number]));
  return memories.map((memory) => {
    const number = numbers.get(memory.memoryRef);
    return number === undefined ? memory : { ...memory, sourceMessage: `#${number}` };
  });
}
