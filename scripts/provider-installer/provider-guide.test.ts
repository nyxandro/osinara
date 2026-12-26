/**
 * Provider guide tests.
 *
 * Constructs covered:
 * - Every failure of the provider boundary leaves a person with a next action.
 * - Every provider is offered and has the addresses the conversation prints.
 */
import { describe, expect, it } from "vitest";

import { AppError } from "../../agent/lib/app-error.js";
import { PROVIDER_FAILURE_CODES } from "../../agent/lib/provider-catalog/provider-failure.js";
import { explainProviderError, PROVIDER_CHOICES, PROVIDER_GUIDES } from "./provider-guide.js";

const providers = PROVIDER_CHOICES.map(({ value }) => value);
const codes = [
  ...Object.values(PROVIDER_FAILURE_CODES),
  "AGENT_PROVIDER_CATALOG_FORMAT_CHANGED",
  "AGENT_PROVIDER_CATALOG_NO_SUITABLE_MODELS",
  "AGENT_PROVIDER_CATALOG_RESPONSE_INVALID",
  "AGENT_PROVIDER_METADATA_RESPONSE_INVALID",
  "AGENT_PROVIDER_METADATA_UNAVAILABLE",
  "AGENT_PROVIDER_SMOKE_ANSWER_INCOMPLETE",
  "AGENT_PROVIDER_SMOKE_ANSWER_INVALID",
  "AGENT_PROVIDER_SMOKE_TOOL_NOT_CALLED",
];
const unexpected = { code: "UNEXPECTED", message: "unexpected" };

describe("provider guide", () => {
  it("offers every provider it describes", () => {
    expect([...providers].sort()).toEqual(Object.keys(PROVIDER_GUIDES).sort());
    for (const { keyUrl, paymentUrl } of Object.values(PROVIDER_GUIDES)) {
      expect(keyUrl).toMatch(/^https:\/\//u);
      expect(paymentUrl).toMatch(/^https:\/\//u);
    }
  });

  it.each([...providers, "groq"] as const)("says what to do after every %s failure", (source) => {
    for (const code of codes) {
      expect(explainProviderError(new AppError(code, "причина"), source, unexpected).hint, code).toBeTruthy();
    }
  });
});
