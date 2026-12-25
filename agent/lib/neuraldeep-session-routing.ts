/**
 * NeuralDeep session-sticky model routing.
 *
 * Exports:
 * - `resolveSessionModelSelection`: binds the requests of one conversation to one upstream of
 *   NeuralDeep and OpenCode Go by the session ID.
 */
import type { LanguageModel } from "ai";

import type { StepModelSelection } from "../runtime/agent-definition.js";
import type { ModelProviderId } from "./model-provider-config.js";
import { conversationOptions } from "./opencode-session.js";

interface SessionModelSelectionInput {
  readonly model: LanguageModel;
  readonly modelContextWindowTokens: number;
  readonly providerId: ModelProviderId;
  readonly sessionId: string;
}

export function resolveSessionModelSelection({
  model,
  modelContextWindowTokens,
  providerId,
  sessionId,
}: SessionModelSelectionInput): StepModelSelection {
  return {
    contextWindowTokens: modelContextWindowTokens,
    model,
    providerOptions: sessionProviderOptions(providerId, sessionId),
  };
}

function sessionProviderOptions(providerId: ModelProviderId, sessionId: string): StepModelSelection["providerOptions"] {
  // NeuralDeep uses this OpenAI-compatible field for sticky upstream routing and KV-cache reuse.
  if (providerId === "neuraldeep") return { neuraldeep: { user: sessionId } };
  // OpenCode Go takes the same thing as a header and refuses requests without it; the transport sets it.
  return providerId === "opencode-go" ? conversationOptions(sessionId) : undefined;
}
