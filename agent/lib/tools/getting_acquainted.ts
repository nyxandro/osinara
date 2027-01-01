/**
 * The permission to raise one thing with a new person, and the end of it (#660).
 *
 * Export:
 * - `getting_acquainted`: `ask` records the topic the answer is about to raise, or refuses; `stop` ends it for good.
 *
 * Key constructs:
 * - Shown only in the private chat of a new person (`acquaintance/acquaintance-tool-surface.ts`).
 * - The call comes before the words: when the model forgets the words, one topic is lost and nothing is repeated.
 * - A refused `ask`, and one the database could not record, is an ordinary answer telling the model to go on without the
 *   addition: as an error it would have the model report a failure to a person who asked for something else.
 */
import { defineTool } from "../../runtime/tool.js";
import { z } from "zod";

import { acquaintancePersonOf } from "../acquaintance/acquaintance-person.js";
import { type AcquaintancePerson, acquaintanceRepository } from "../acquaintance/acquaintance-repository.js";
import { withCallExamples, type CallExamples } from "../tool-call-examples.js";
import { requireAction, requiredString, requireInputRecord, requireOnlyFields } from "../tool-input-validation.js";
import { turnPresence } from "../turn-presence.js";

const INPUT_ERROR_CODE = "AGENT_ACQUAINTANCE_INPUT_INVALID";
const TOOL_ACTIONS = ["ask", "stop"] as const;
const FIELDS = ["about", "action", "topic"] as const;
const ABOUT_MAX_LENGTH = 200;
const TOPIC_MAX_LENGTH = 40;

const schema = z.object({
  about: z.string().optional().describe("Required for action=ask, in Russian, up to 200 characters: what exactly you ask or offer, so that a tap days later is clear."),
  action: z.enum(TOOL_ACTIONS).describe("Required action: ask or stop."),
  topic: z.string().optional().describe("Required for action=ask: a topic named in the acquaintance block."),
}).strict();

function requireGettingAcquaintedInput(input: unknown) {
  const payload = requireInputRecord(input, "getting_acquainted", INPUT_ERROR_CODE);
  requireOnlyFields(payload, FIELDS, "getting_acquainted", INPUT_ERROR_CODE);
  const action = requireAction(payload, "getting_acquainted", TOOL_ACTIONS, INPUT_ERROR_CODE);
  if (action === "stop") return { action } as const;
  return {
    about: requiredString(payload, "about", INPUT_ERROR_CODE, "в каком городе человек", { maxLength: ABOUT_MAX_LENGTH }),
    action,
    topic: requiredString(payload, "topic", INPUT_ERROR_CODE, "city", { maxLength: TOPIC_MAX_LENGTH }),
  } as const;
}

const REFUSED = {
  accepted: false,
  nextStep: "Nothing may be added now. Answer their request as usual, with no question about them and no tip, and do not mention this.",
} as const;
const NOT_HERE = { stopped: false, nextStep: "Nobody is being asked anything here. Answer as usual." } as const;

async function recorded(person: AcquaintancePerson, step: Parameters<typeof acquaintanceRepository.raise>[1]): Promise<boolean> {
  try {
    return await acquaintanceRepository.raise(person, step, new Date());
  } catch (error) {
    console.error(JSON.stringify({
      code: "AGENT_ACQUAINTANCE_UNAVAILABLE", error: error instanceof Error ? error.message : String(error), where: "ask",
    }));
    return false;
  }
}

export const GETTING_ACQUAINTED_CALL_EXAMPLES: CallExamples = {
  ask: { about: "в каком городе человек, чтобы напоминать по его времени", action: "ask", topic: "city" },
  stop: { action: "stop" },
};

export default withCallExamples(defineTool({
  description: [
    "Getting acquainted with this new person, by the rules of the acquaintance block.",
    "Ask, right before the final answer that will raise one topic with them: {\"action\":\"ask\",\"topic\":\"city\",\"about\":\"в каком городе человек\"}. Accepted, add the words after a [[split]] line; refused, answer without them.",
    "Stop, when the person does not want questions about themselves or tips: {\"action\":\"stop\"}; it ends for good.",
  ].join(" "),
  inputSchema: schema,
  // The step is keyed on the call id, and ending twice changes nothing.
  replaySafe: true,
  async execute(input, ctx) {
    const parsed = requireGettingAcquaintedInput(input);
    const person = acquaintancePersonOf(ctx, turnPresence(ctx.session));
    if (parsed.action === "stop") {
      if (person === null) return NOT_HERE;
      await acquaintanceRepository.stop(person.userId, new Date());
      return { stopped: true, nextStep: "Agree in a few words and raise nothing about it again." };
    }
    if (person === null || !await recorded(person, { about: parsed.about, callId: ctx.callId, topic: parsed.topic, turnId: ctx.session.turn.id })) {
      return REFUSED;
    }
    return {
      accepted: true,
      nextStep: "Now write the whole final answer to their request, then a line with only [[split]], then the addition in one or two sentences, with its buttons at the very end.",
    };
  },
}), GETTING_ACQUAINTED_CALL_EXAMPLES);
