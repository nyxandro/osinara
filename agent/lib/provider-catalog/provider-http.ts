/**
 * One bounded GET to a provider with its failures named.
 *
 * Exports:
 * - `requestProviderJson`: decoded JSON body, or an `AppError` that says why there is none.
 *
 * Key construct:
 * - The deadline covers headers and body together and holds even when `fetch` ignores cancellation.
 */
import { AppError } from "../app-error.js";
import type { ProviderCatalogFetch } from "./provider-catalog-types.js";
import { failureReasonFromResponse, providerFailure, type FailureSource } from "./provider-failure.js";

const MAX_TIMEOUT_MS = 30_000;

export interface ProviderJsonRequest {
  readonly apiKey?: string;
  readonly fetch: ProviderCatalogFetch;
  readonly source: FailureSource;
  readonly timeoutMs: number;
  readonly url: string;
}

export async function requestProviderJson(request: ProviderJsonRequest): Promise<unknown> {
  const { apiKey, source, timeoutMs } = request;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new AppError(
      "AGENT_PROVIDER_TIMEOUT_INVALID",
      `Время ожидания поставщика должно быть целым числом от 1 до ${MAX_TIMEOUT_MS} мс`,
    );
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(providerFailure("timeout", source));
    }, timeoutMs);
  });
  try {
    const response = await Promise.race([
      request.fetch(request.url, {
        headers: apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` },
        method: "GET",
        signal: controller.signal,
      }),
      deadline,
    ]);
    const body = await Promise.race([response.text(), deadline]);
    if (!response.ok) {
      const { providerText, reason } = failureReasonFromResponse(source, response.status, body);
      throw providerFailure(reason, source, { providerText, statusCode: response.status });
    }
    return decodeJson(body, source, response.status);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw providerFailure("network", source, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

function decodeJson(body: string, source: FailureSource, statusCode: number): unknown {
  try {
    return JSON.parse(body);
  } catch (error) {
    throw providerFailure("answer-unreadable", source, { cause: error, statusCode });
  }
}
