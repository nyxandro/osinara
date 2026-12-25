/**
 * Reasoning choices read from provider metadata.
 *
 * Exports:
 * - `REASONING_EFFORTS`: every effort our transports can send, strongest first.
 * - `effortSelection`: a provider's effort word as a choice, or null for a word we do not know.
 * - `effortSelections`: the known words of a list, in the provider's order.
 * - `offeredReasoning`: choices without repetitions and a default that is one of them.
 */
import type { ProviderCatalogModel, ReasoningEffort, ReasoningSelection } from "./provider-catalog-types.js";

export const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "max",
  "xhigh",
  "high",
  "medium",
  "low",
  "minimal",
];

export function effortSelection(value: unknown): ReasoningSelection | null {
  if (value === "none") return { type: "none" };
  const effort = REASONING_EFFORTS.find((known) => known === value);
  return effort === undefined ? null : { effort, type: "effort" };
}

export function effortSelections(values: readonly unknown[]): ReasoningSelection[] {
  return values.flatMap((value) => effortSelection(value) ?? []);
}

function selectionKey(selection: ReasoningSelection): string {
  if (selection.type === "none") return "none";
  return selection.type === "effort" ? `effort:${selection.effort}` : `enabled:${selection.mode}`;
}

/** A default outside the choices is dropped, not the model: it only preselects an answer. */
export function offeredReasoning(
  options: readonly ReasoningSelection[],
  defaultOption: ReasoningSelection | null,
): Pick<ProviderCatalogModel, "defaultReasoningOption" | "reasoningOptions"> {
  const unique = new Map(options.map((option) => [selectionKey(option), option]));
  return {
    defaultReasoningOption: defaultOption === null
      ? null
      : unique.get(selectionKey(defaultOption)) ?? null,
    reasoningOptions: [...unique.values()],
  };
}
