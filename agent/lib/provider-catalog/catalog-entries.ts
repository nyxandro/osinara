/**
 * Entry-by-entry reading of a provider's model list.
 *
 * Exports:
 * - `catalogTextSchema`, `tokenLimitSchema`, `textListSchema`: field schemas shared by the parsers.
 * - `readCatalogEntries`: the raw entries of a `{data: […]}` list.
 * - `readEntryId`: the entry's identifier, or null when it has no usable one.
 * - `entryLabel`: what to call an entry in the log, with its position standing in for a missing id.
 * - `collectCatalogModels`: the only place that decides what a parsed list becomes.
 *
 * Key construct:
 * - One entry we cannot read never hides the others: on 2026-12-24 a new field in two of OpenRouter's
 *   489 models made the whole list unusable. The list is refused only when nothing is left of it.
 */
import { z } from "zod";

import { providerCatalogError } from "./provider-catalog-errors.js";
import type {
  CatalogEntryResult,
  ProviderCatalogModel,
  ProviderId,
  SkippedCatalogEntry,
} from "./provider-catalog-types.js";
import { offeredReasoning } from "./reasoning-options.js";

/** Matches the limit of a model id in the runtime configuration. */
const MAX_TEXT_CHARACTERS = 200;

/** Names are printed to a terminal, so an entry with control characters in them is not readable. */
export const catalogTextSchema = z.string().trim().min(1).max(MAX_TEXT_CHARACTERS).regex(/^\P{Cc}+$/u);
export const tokenLimitSchema = z.number().int().positive();
export const textListSchema = z.array(z.string());

const catalogSchema = z.object({ data: z.array(z.unknown()) });
const identifiedEntrySchema = z.object({ id: catalogTextSchema });

export function readCatalogEntries(providerId: ProviderId, body: unknown): readonly unknown[] {
  const catalog = catalogSchema.safeParse(body);
  if (!catalog.success) throw providerCatalogError("response-invalid", providerId);
  return catalog.data.data;
}

export function readEntryId(entry: unknown): string | null {
  const identified = identifiedEntrySchema.safeParse(entry);
  return identified.success ? identified.data.id : null;
}

export function entryLabel(entry: unknown, index: number): string {
  return readEntryId(entry) ?? `#${index}`;
}

export function collectCatalogModels(
  providerId: ProviderId,
  results: readonly CatalogEntryResult[],
  onSkipped?: (entries: readonly SkippedCatalogEntry[]) => void,
): ProviderCatalogModel[] {
  const models = new Map<string, ProviderCatalogModel>();
  const skipped: SkippedCatalogEntry[] = [];
  for (const result of results) {
    if (result.kind !== "model") {
      skipped.push(result);
    } else if (!models.has(result.model.id)) {
      // The first of two equal ids wins: the order is the provider's own ranking.
      models.set(result.model.id, {
        ...result.model,
        ...offeredReasoning(result.model.reasoningOptions, result.model.defaultReasoningOption),
      });
    }
  }
  if (skipped.length > 0) onSkipped?.(skipped);
  if (models.size > 0) return [...models.values()];

  // An unreadable entry may well have been a suitable one, so it changes what the person is told.
  const unreadable = skipped.filter(({ kind }) => kind === "unreadable").length;
  throw providerCatalogError(unreadable > 0 ? "format-changed" : "no-suitable-models", providerId, {
    details: { entries: results.length, unreadable },
  });
}
