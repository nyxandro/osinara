/**
 * What a turn with a new person is told about getting acquainted (#660).
 *
 * Export:
 * - `acquaintanceInstructions`: the block of `lib/acquaintance/acquaintance-block.ts`, or none. It is a system instruction
 *   here and rides in the turn tail at the transport boundary (`lib/prompt/turn-memory-projection.ts`), so it never stays
 *   in the history and leaves the cached prefix intact.
 *
 * A failed read is logged and the turn goes on without the block: nothing is asked, and the answer is not at stake.
 */
import { formatAcquaintance } from "../lib/acquaintance/acquaintance-block.js";
import { acquaintancePersonOf } from "../lib/acquaintance/acquaintance-person.js";
import { acquaintanceRepository } from "../lib/acquaintance/acquaintance-repository.js";
import { resolvePresence } from "../lib/turn-presence.js";
import type { InstructionResolver } from "../runtime/prompt/turn-instructions.js";

export const acquaintanceInstructions: InstructionResolver = {
  name: "acquaintance",
  async resolve(ctx) {
    const person = acquaintancePersonOf(ctx, resolvePresence(ctx));
    if (person === null) return null;
    try {
      const state = await acquaintanceRepository.load(person, new Date());
      return state === null ? null : { content: formatAcquaintance(state), role: "system" };
    } catch (error) {
      console.error(JSON.stringify({
        code: "AGENT_ACQUAINTANCE_UNAVAILABLE", error: error instanceof Error ? error.message : String(error), where: "instructions",
      }));
      return null;
    }
  },
};
