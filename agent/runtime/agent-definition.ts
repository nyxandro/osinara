/**
 * What the application gives the runtime to run its agent.
 *
 * Exports:
 * - `RuntimeAgent`: base prompt, turn instruction resolvers, per-step tools, skills, model choice,
 *   the turn limits, the patience with a silent model, the call before each model step, the check of a
 *   final answer and the notice about a tool call's input.
 * - `StepStartContext`: what that call sees.
 * - `StepModelSelection`: the model of one step with its provider options and context window.
 *
 * Every member is explicit: the runtime has no fallback model, no default resolver order and no
 * default limits.
 */
import type { LanguageModel, ModelMessage } from "ai";
import type { SharedV4ProviderOptions } from "@ai-sdk/provider";

import type { DynamicResolveContext, SessionAuth, SessionParent, SessionTurn } from "./context.js";
import type { InstructionResolver } from "./prompt/turn-instructions.js";
import type { SkillDefinition } from "./skills/definition.js";
import type { ToolDefinition } from "./tool.js";
import type { ModelOutagePatience } from "./turn/model-outage.js";

export interface StepModelSelection {
  readonly contextWindowTokens: number;
  readonly model: LanguageModel;
  readonly providerOptions: SharedV4ProviderOptions | undefined;
}

export interface StepStartContext {
  readonly channel: DynamicResolveContext["channel"];
  readonly session: {
    readonly auth: SessionAuth;
    readonly id: string;
    /** Set for a delegated child turn. */
    readonly parent?: SessionParent;
    readonly turn: SessionTurn;
  };
}

export interface FinalAnswerContext extends StepStartContext {
  readonly text: string;
  readonly timesReturned: number;
}

export interface RuntimeAgent {
  /** `composeBasePrompt` output: authored instructions plus the runtime's fixed rules. */
  readonly basePrompt: string;
  /**
   * Checks the text a step ends the turn with, before it is recorded or delivered. A notice sends
   * the answer back to the model with it; `undefined` accepts the answer. What the model writes
   * instead is checked again, `timesReturned` counting the returns of this turn so far; the runtime
   * returns an answer at most twice.
   */
  checkFinalAnswer(context: FinalAnswerContext): Promise<string | undefined>;
  /** Share of the model's context window at which history is compacted before a step. */
  readonly compactionThresholdPercent: number;
  /** Resolvers in the order their blocks appear; they run once per turn. */
  readonly instructionResolvers: readonly InstructionResolver[];
  /** Model calls one turn may make; the next one fails the turn with a coded error. */
  readonly maxModelSteps: number;
  /** How long this turn waits for a model that does not answer; asked before each step's model calls. */
  modelOutagePatience(context: Pick<StepStartContext, "session">): ModelOutagePatience;
  /** History messages the application sends again after a compaction; the summary leaves them out. */
  readonly restatedAfterCompaction: (message: ModelMessage) => boolean;
  /** Authored tools placed right after the built-ins, before `agent` and the surface. */
  readonly staticToolNames: readonly string[];
  /** The turn's skills by name; the runtime syncs their packages into the sandbox and lists them. */
  resolveSkills(context: DynamicResolveContext): Promise<Readonly<Record<string, SkillDefinition>>>;
  /** The whole tool surface of one step; it is rebuilt before every model call. */
  resolveTools(context: DynamicResolveContext): Promise<Readonly<Record<string, ToolDefinition<any, any>>>>;
  selectModel(input: { readonly sessionId: string; readonly stepIndex: number }): StepModelSelection;
  /**
   * Runs right before each model call of a turn: every tool result of
   * the previous step is in that call's prompt. Not run again for a step recorded before a crash.
   */
  stepStarted(context: StepStartContext): Promise<void>;
  /**
   * What the model should read about the input of a call that has run, after its result; `undefined` adds
   * nothing. Computed from the call alone, so a call run again after a restart reads the same.
   */
  toolInputNotice(call: {
    readonly callId: string;
    /** The call ended with an error the model reads. */
    readonly failed: boolean;
    readonly input: unknown;
    readonly session: StepStartContext["session"];
    readonly toolName: string;
  }): string | undefined;
}
