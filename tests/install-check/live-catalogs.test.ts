/**
 * Live model lists of the providers that show them without a key.
 *
 * A provider adds a field and nobody here notices: that is how OpenRouter and OpenCode Go became
 * impossible to install with (#647). Runs only in the install check, never in the ordinary suites: a
 * foreign service that is down says nothing about a change of ours.
 */
import { describe, expect, it } from "vitest";

import { fetchProviderCatalog, type ProviderId } from "../../agent/lib/provider-catalog/provider-catalog.js";
import type { SkippedCatalogEntry } from "../../agent/lib/provider-catalog/provider-catalog-types.js";

const TIMEOUT_MS = 30_000;
/** Fewer offered models would mean that a change of the format hides most of the list. */
const EXPECTED_MODELS: readonly (readonly [ProviderId, number])[] = [["openrouter", 100], ["opencode-go", 10]];

describe.runIf(process.env.RUN_LIVE_CATALOGS === "true")("live provider catalogs", () => {
  it.each(EXPECTED_MODELS)("%s still has a readable list", async (providerId, expected) => {
    const unreadable: SkippedCatalogEntry[] = [];
    const models = await fetchProviderCatalog({
      fetch: globalThis.fetch,
      onSkipped: (entries) => void unreadable.push(...entries.filter(({ kind }) => kind === "unreadable")),
      providerId,
      timeoutMs: TIMEOUT_MS,
    });

    expect(models.length).toBeGreaterThanOrEqual(expected);
    expect(unreadable, "entries of an unknown format").toEqual([]);
  }, TIMEOUT_MS * 2);
});
