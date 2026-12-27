/**
 * Shared provider catalog test fixtures.
 *
 * Exports:
 * - `REQUEST_TIMEOUT_MS`: bounded deadline used by deterministic tests.
 * - `jsonResponse`: creates a real Fetch API JSON response.
 * - `createFetch`: creates an injected fetch spy returning one response.
 * - `createRoutedFetch`: answers by URL, so a request nobody expected fails the test.
 * - `openRouterEntry`, `openCodeGoEntry`, `deepSeekEntry`: complete live entries as published on
 *   2026-12-24, with targeted overrides.
 * - `foreignEntries`: anything a provider's JSON can carry in place of a model.
 */
import fc from "fast-check";
import { vi } from "vitest";

import type { ProviderCatalogFetch } from "./provider-catalog.js";

export const REQUEST_TIMEOUT_MS = 1_000;

/** Builds a real Fetch API response so tests exercise body parsing as well as schemas. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

/** Captures one request while keeping each provider test independent of global fetch state. */
export function createFetch(
  response: Response,
): ProviderCatalogFetch & ReturnType<typeof vi.fn> {
  return vi.fn(async () => response);
}

export function createRoutedFetch(
  responses: Readonly<Record<string, Response>>,
): ProviderCatalogFetch & ReturnType<typeof vi.fn> {
  return vi.fn(async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : input.toString();
    const response = responses[url];
    if (!response) throw new Error(`Unexpected test URL: ${url}`);
    return response;
  });
}

export function openRouterEntry(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    context_length: 200_000,
    endpoints: ["/api/v1/chat/completions", "/api/v1/completions"],
    expiration_date: null,
    id: "vendor/agent-model",
    name: "Vendor: Agent Model",
    pricing: { completion: "0.0000006", prompt: "0.00000015" },
    supported_parameters: ["tools", "tool_choice"],
    top_provider: { context_length: 200_000, is_moderated: false, max_completion_tokens: 32_000 },
    ...overrides,
  };
}

export function openCodeGoEntry(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    api: { "chat-completions": { base_url: "https://opencode.ai/inference/go/openai/v1" } },
    capabilities: { reasoning: { supported: true }, tools: { supported: true } },
    go: { featured: false, training: false },
    id: "go-model",
    limit: { context: 1_000_000, output: 131_072 },
    modalities: { input: ["text", "image/jpeg", "image/png"], output: ["text"] },
    name: "Go Model",
    object: "model",
    recommended_api: "chat-completions",
    type: "chat",
    ...overrides,
  };
}

export function deepSeekEntry(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    context_window: 1_048_576,
    effort: { default_level: "high", supported_levels: ["low", "high", "max"] },
    id: "deepseek-flash",
    input_modalities: ["text", "image"],
    max_output_tokens: 393_216,
    name: "DeepSeek-V4.1-Flash",
    object: "model",
    output_modalities: ["text"],
    owned_by: "deepseek",
    ...overrides,
  };
}

/**
 * The channel carries any JSON: scalars, unknown objects, and a real entry with one field replaced or
 * removed. The id keeps such an entry apart from the valid ones around it.
 */
export function foreignEntries(entry: Readonly<Record<string, unknown>>): fc.Arbitrary<unknown> {
  // Plain JSON rarely contains the numbers that are almost right: negative, zero, fractional.
  const replacement = fc.oneof(fc.jsonValue(), fc.constant(undefined), fc.integer({ max: 1 }), fc.double({ noNaN: true }));
  const damaged = fc.tuple(fc.constantFrom(...Object.keys(entry)), replacement)
    .map(([field, value]) => ({ ...entry, id: "damaged/entry", [field]: value }));
  return fc.oneof(fc.jsonValue(), damaged);
}
