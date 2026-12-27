/**
 * Provider catalog public and internal contracts.
 *
 * Exports:
 * - `ProviderId`: supported live model-catalog providers.
 * - `ProviderProtocol`: runtime protocols accepted by the installer boundary.
 * - `ReasoningEffort`: normalized effort values published by provider metadata.
 * - `ReasoningSelection`: installer-ready disabled, effort, or provider-native enabled choice.
 * - `ProviderCatalogModel`: one model that can be installed; every required field is proven.
 * - `ModelPrice`, `ModelRestriction`: facts a person needs to choose between models.
 * - `CatalogEntryResult`, `SkippedCatalogEntry`: what became of one entry of a provider's list.
 * - `ProviderCatalogFetch`: injected Fetch API-compatible dependency.
 * - `FetchProviderCatalogOptions`: explicit catalog request inputs.
 */
export type ProviderId = "deepseek" | "minimax" | "neuraldeep" | "opencode-go" | "openrouter";

export type ProviderProtocol = "anthropic-messages" | "openai-chat-completions";

export type ReasoningEffort =
  | "max"
  | "xhigh"
  | "high"
  | "medium"
  | "low"
  | "minimal";

export type ReasoningSelection =
  | { readonly type: "none" }
  | { readonly effort: ReasoningEffort; readonly type: "effort" }
  | { readonly mode: "adaptive" | "enabled"; readonly type: "enabled" };

/** US dollars per one million tokens. */
export interface ModelPrice {
  readonly input: number;
  readonly output: number;
}

/**
 * `free-daily-limit`: costs nothing, but the provider answers only a few dozen requests a day;
 * `trains-on-requests`: the provider keeps the conversations to train models.
 */
export type ModelRestriction = "free-daily-limit" | "trains-on-requests";

/** A model with a missing limit or capability never becomes this type; the entry is skipped instead. */
export interface ProviderCatalogModel {
  readonly contextWindowTokens: number;
  readonly defaultReasoningOption: ReasoningSelection | null;
  readonly displayName: string;
  /** Announced shutdown date, `YYYY-MM-DD`. */
  readonly expiresOn?: string;
  readonly id: string;
  /** Set by the provider's own data (popularity, a featured mark), never by a list of names here. */
  readonly isRecommended?: boolean;
  readonly maxOutputTokens: number;
  readonly priceUsdPerMillionTokens?: ModelPrice;
  readonly protocol: ProviderProtocol;
  readonly reasoningOptions: readonly ReasoningSelection[];
  readonly restriction?: ModelRestriction;
  readonly supportsImageInput: boolean;
  readonly supportsTools: true;
}

/**
 * `unreadable`: the entry does not match the format we know; `unsuitable`: it was read and cannot run
 * the agent (no tools, no text, a protocol we do not speak).
 */
export interface SkippedCatalogEntry {
  readonly id: string;
  readonly kind: "unreadable" | "unsuitable";
}

export type CatalogEntryResult =
  | { readonly kind: "model"; readonly model: ProviderCatalogModel }
  | SkippedCatalogEntry;

export type ProviderCatalogFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface FetchProviderCatalogOptions {
  readonly apiKey?: string;
  readonly fetch: ProviderCatalogFetch;
  /** Told once per request which entries are not offered, before the list is returned or refused. */
  readonly onSkipped?: (entries: readonly SkippedCatalogEntry[]) => void;
  readonly providerId: ProviderId;
  /** Deadline of each request, headers and body together. */
  readonly timeoutMs: number;
}
