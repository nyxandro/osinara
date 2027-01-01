/**
 * Osinara's agent as the runtime runs it.
 *
 * Export:
 * - `createOsinaraAgent`: the base prompt from `instructions.md`, the turn blocks in their fixed
 *   order, the tool surface and skills of the verified conversation, the primary model with
 *   NeuralDeep session routing, the step limit, the compaction threshold, the record made
 *   before each model step (delivery of the messages shown to a running turn), the check of a final
 *   answer before delivery, and the notice about foreign letters in what a tool call wrote.
 *
 * The block order is explicit here: the trust zone rules first,
 * then delegation and chat preferences, the reaction set and the previous-task note (user-role
 * history entries), and the volatile memory payload last.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { AGENT_COMPACTION_THRESHOLD, AGENT_MAX_MODEL_STEPS_PER_TURN } from "./config.js";
import { acquaintanceInstructions } from "./instructions/acquaintance.js";
import { conversationModeInstructions } from "./instructions/conversation-mode.js";
import { delegationInstructions } from "./instructions/delegation.js";
import { longTaskCardInstructions } from "./instructions/long-task-cards.js";
import { presentationPreferenceInstructions } from "./instructions/presentation-preferences.js";
import { previousTaskStepsInstructions } from "./instructions/previous-task-steps.js";
import { reactionSetInstructions } from "./instructions/reaction-set.js";
import { retrievedMemoryInstructions } from "./instructions/retrieved-memory.js";
import { checkTelegramAnswer } from "./lib/answer-files/telegram-answer-files.js";
import { modelOutagePatience } from "./lib/model-outage-patience.js";
import { modelProviderConfig } from "./lib/model-provider-config.js";
import { primaryModel } from "./lib/model-registry.js";
import { isMemoryReviewSession } from "./lib/memory-review/memory-review-session.js";
import { isProfileCardMessage } from "./lib/prompt/profile-card.js";
import { resolveSessionModelSelection } from "./lib/neuraldeep-session-routing.js";
import type { RuntimeAgent } from "./runtime/agent-definition.js";
import { composeBasePrompt } from "./runtime/prompt/system-prompt.js";
import { resolveScopedSkills } from "./skills/scoped.js";
import { foreignLettersToolNotice } from "./lib/text-check/foreign-letters-notice.js";
import { recordTurnInterjectionDelivery } from "./lib/turn-interjection/turn-interjection-delivery.js";
import { recordBackgroundTaskStep } from "./lib/background-tasks/background-task-turn-events.js";
import { resolveToolSurface } from "./tools/capabilities.js";

// Read from the project tree (the image keeps `agent/`): the bundled `.runtime/agent/main.js` has no
// `instructions.md` next to it.
const AUTHORED_INSTRUCTIONS = { content: readFileSync(resolve("agent/instructions.md"), "utf8"), name: "instructions" };

export function createOsinaraAgent(): RuntimeAgent {
  const contextWindowTokens = modelProviderConfig.agent.models.primary.contextWindowTokens;
  return {
    basePrompt: composeBasePrompt({ instructions: AUTHORED_INSTRUCTIONS, toolsAvailable: true }),
    // Files an answer shows must reach the chat; the model fixes an unsendable one before delivery.
    checkFinalAnswer: (ctx) => checkTelegramAnswer(ctx),
    compactionThresholdPercent: AGENT_COMPACTION_THRESHOLD,
    instructionResolvers: [
      conversationModeInstructions,
      delegationInstructions,
      presentationPreferenceInstructions,
      longTaskCardInstructions,
      acquaintanceInstructions,
      reactionSetInstructions,
      previousTaskStepsInstructions,
      retrievedMemoryInstructions,
    ],
    maxModelSteps: AGENT_MAX_MODEL_STEPS_PER_TURN,
    // A run by schedule waits out an outage that would only have lost it; a chat hears of it in two minutes.
    modelOutagePatience,
    restatedAfterCompaction: isProfileCardMessage,
    resolveSkills: resolveScopedSkills,
    resolveTools: resolveToolSurface,
    selectModel: ({ sessionId }) => resolveSessionModelSelection({
      model: primaryModel,
      modelContextWindowTokens: contextWindowTokens,
      providerId: modelProviderConfig.provider,
      sessionId,
    }),
    staticToolNames: [],
    // Messages shown to a running turn count as delivered once a model step had them in its prompt; a
    // background task's step is counted against its limit before the model is paid (#519).
    stepStarted: async (ctx) => {
      await recordTurnInterjectionDelivery(ctx);
      await recordBackgroundTaskStep(ctx);
    },
    // A slip in a file, a record or a letter stays there; the agent learns of it with the call's result. The silent
    // review of a group cannot change a record it has saved: told of a slip, it would only save the fact twice.
    toolInputNotice: ({ session, ...call }) => isMemoryReviewSession({ session }) ? undefined : foreignLettersToolNotice(call),
  };
}
