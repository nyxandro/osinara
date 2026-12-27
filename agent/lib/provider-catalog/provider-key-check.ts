/**
 * Free check of a provider key right after it was typed.
 *
 * Exports:
 * - `ProviderKeyStanding`: what is known about an accepted key before any paid request.
 * - `checkProviderKey`: resolves to the standing; rejects with a named reason when the key does not work.
 *
 * Key construct:
 * - Each provider is asked at an address that costs nothing and does check the key. OpenRouter's model
 *   list is not one: it answers 200 to any key. Addresses were verified with a wrong key on 2026-12-24.
 */
import { z } from "zod";

import { PROVIDER_CATALOG_ENDPOINTS } from "./provider-catalog.js";
import type { ProviderCatalogFetch, ProviderId } from "./provider-catalog-types.js";
import { requestProviderJson } from "./provider-http.js";

/**
 * `never-paid`: the account has never been topped up, so only free models would answer;
 * `limit-reached`: a spending or usage limit of this key is used up for now.
 */
export type ProviderKeyStanding =
  | { readonly kind: "accepted" }
  | { readonly kind: "limit-reached"; readonly resetsAt: Date | null }
  | { readonly kind: "never-paid" }
  | { readonly kind: "no-money" };

export interface ProviderKeyCheckOptions {
  readonly apiKey: string;
  readonly fetch: ProviderCatalogFetch;
  readonly providerId: ProviderId;
  readonly timeoutMs: number;
}

const KEY_CHECK_URLS: Readonly<Record<ProviderId, string>> = {
  deepseek: "https://api.deepseek.com/user/balance",
  minimax: PROVIDER_CATALOG_ENDPOINTS.minimax.url,
  neuraldeep: PROVIDER_CATALOG_ENDPOINTS.neuraldeep.url,
  "opencode-go": "https://opencode.ai/inference/go/v1/usage",
  openrouter: "https://openrouter.ai/api/v1/key",
};

const ACCEPTED: ProviderKeyStanding = { kind: "accepted" };

const deepSeekBalanceSchema = z.object({ is_available: z.literal(false) });
const openRouterCapSchema = z.object({
  data: z.object({
    effective_budget: z.object({ resets_at: z.unknown().optional() }).nullish().catch(undefined),
    limit_remaining: z.number().max(0),
  }),
});
const openRouterFreeTierSchema = z.object({ data: z.object({ is_free_tier: z.literal(true) }) });
const goUsageSchema = z.object({ usage: z.record(z.string(), z.unknown()) });
const goExhaustedMeterSchema = z.object({
  resetsAt: z.unknown().optional(),
  status: z.literal("rate-limited"),
});

function readDate(value: unknown): Date | null {
  const date = typeof value === "string" ? new Date(value) : null;
  return date === null || Number.isNaN(date.getTime()) ? null : date;
}

/** An answer in an unknown shape still proves the key: only what is stated clearly becomes a warning. */
function readStanding(providerId: ProviderId, body: unknown): ProviderKeyStanding {
  if (providerId === "deepseek") {
    return deepSeekBalanceSchema.safeParse(body).success ? { kind: "no-money" } : ACCEPTED;
  }
  if (providerId === "openrouter") {
    const cap = openRouterCapSchema.safeParse(body);
    if (cap.success) return { kind: "limit-reached", resetsAt: readDate(cap.data.data.effective_budget?.resets_at) };
    // The account balance itself is visible only to management keys.
    return openRouterFreeTierSchema.safeParse(body).success ? { kind: "never-paid" } : ACCEPTED;
  }
  if (providerId === "opencode-go") {
    const meters = Object.values(goUsageSchema.safeParse(body).data?.usage ?? {});
    const resets = meters.flatMap((meter) => {
      const exhausted = goExhaustedMeterSchema.safeParse(meter);
      return exhausted.success ? [readDate(exhausted.data.resetsAt)] : [];
    });
    if (resets.length === 0) return ACCEPTED;
    // Every exhausted window has to pass, so the latest one is the answer.
    const known = resets.flatMap((date) => date?.getTime() ?? []);
    return { kind: "limit-reached", resetsAt: known.length === resets.length ? new Date(Math.max(...known)) : null };
  }
  return ACCEPTED;
}

export async function checkProviderKey(options: ProviderKeyCheckOptions): Promise<ProviderKeyStanding> {
  const { apiKey, fetch, providerId, timeoutMs } = options;
  const body = await requestProviderJson({
    apiKey,
    fetch,
    source: providerId,
    timeoutMs,
    url: KEY_CHECK_URLS[providerId],
  });
  return readStanding(providerId, body);
}
