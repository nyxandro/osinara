/**
 * Structured reasoning selection prompt boundary.
 *
 * Exports:
 * - `encodeReasoningSelection`: canonical stable ID for string-only prompt values.
 * - `decodeReasoningSelection`: strict ID parser for the standalone structured contract.
 * - `reasoningSelectionLabel`: Russian label for operator-facing choices.
 * - `isReasoningSelection`: runtime validation for injected catalog metadata.
 * - `chooseReasoning`: the one question about reasoning, asked only when there is a choice.
 */
import type {
  NormalizedModel,
  PromptAdapter,
  ReasoningEffort,
  ReasoningSelection,
  ReasoningSelectionMarker,
} from "./contracts.js";
import { InstallerError } from "./errors.js";

const REASONING_EFFORTS = new Set<ReasoningEffort>([
  "max",
  "xhigh",
  "high",
  "medium",
  "low",
  "minimal",
]);

/** From the least thinking to the most; the question lists its options in this order. */
const REASONING_LABELS: Readonly<Record<string, string>> = {
  none: "Без рассуждений",
  "effort:minimal": "Думать совсем немного",
  "effort:low": "Думать недолго",
  "effort:medium": "Думать умеренно",
  "effort:high": "Думать тщательно",
  "effort:xhigh": "Думать очень тщательно",
  "effort:max": "Думать как можно дольше",
  "enabled:adaptive": "Модель сама решает, сколько думать",
  "enabled:enabled": "Думать всегда",
};
const LABEL_ORDER = Object.keys(REASONING_LABELS);

export function isReasoningSelection(value: unknown): value is ReasoningSelection {
  if (typeof value !== "object" || value === null || !("type" in value)) return false;
  const selection = value as Record<string, unknown>;
  if (selection.type === "none") {
    return Object.keys(selection).length === 1;
  }
  if (selection.type === "effort") {
    return (
      Object.keys(selection).length === 2 &&
      typeof selection.effort === "string" &&
      REASONING_EFFORTS.has(selection.effort as ReasoningEffort)
    );
  }
  return (
    selection.type === "enabled" &&
    Object.keys(selection).length === 2 &&
    (selection.mode === "adaptive" || selection.mode === "enabled")
  );
}

export function encodeReasoningSelection(selection: ReasoningSelection): string {
  if (!isReasoningSelection(selection)) {
    throw new InstallerError(
      "OSINARA_INSTALL_REASONING_SELECTION_INVALID",
      "Каталог содержит некорректный вариант рассуждений",
    );
  }
  if (selection.type === "none") return "none";
  if (selection.type === "effort") return `effort:${selection.effort}`;
  return `enabled:${selection.mode}`;
}

export function decodeReasoningSelection(id: string): ReasoningSelection {
  if (id === "none") return { type: "none" };
  const [type, value, extra] = id.split(":");
  if (extra === undefined && type === "effort" && REASONING_EFFORTS.has(value as ReasoningEffort)) {
    return { effort: value as ReasoningEffort, type: "effort" };
  }
  if (extra === undefined && type === "enabled" && (value === "adaptive" || value === "enabled")) {
    return { mode: value, type: "enabled" };
  }
  throw new InstallerError(
    "OSINARA_INSTALL_REASONING_SELECTION_INVALID",
    "Выбран неизвестный вариант рассуждений",
  );
}

export function reasoningSelectionLabel(selection: ReasoningSelection): string {
  return REASONING_LABELS[encodeReasoningSelection(selection)] as string;
}

export async function chooseReasoning(model: NormalizedModel, prompts: PromptAdapter): Promise<{
  readonly reasoning: ReasoningSelection | null;
  readonly reasoningSelection: ReasoningSelectionMarker;
}> {
  const [first, ...rest] = model.reasoningOptions;
  if (first === undefined) return { reasoning: null, reasoningSelection: "unavailable" };
  if (rest.length === 0) return { reasoning: first, reasoningSelection: "automatic-single" };

  const ids = model.reasoningOptions.map(encodeReasoningSelection)
    .sort((left, right) => LABEL_ORDER.indexOf(left) - LABEL_ORDER.indexOf(right));
  // The provider knows its model best; without its word the cheapest and fastest answer is suggested.
  const suggested = model.defaultReasoningOption ?? model.reasoningOptions.find(({ type }) => type === "none");
  const id = await prompts.select(
    `Сколько ${model.displayName} думать перед ответом? Чем дольше, тем точнее, но медленнее и дороже.`,
    ids.map((value) => ({ label: REASONING_LABELS[value]!, value })),
    suggested === undefined ? undefined : { defaultValue: encodeReasoningSelection(suggested) },
  );
  return { reasoning: decodeReasoningSelection(id), reasoningSelection: "explicit" };
}
