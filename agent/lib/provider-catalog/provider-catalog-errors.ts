/**
 * Catalog failures that are not about reaching the provider: its answer came and cannot be used.
 *
 * Exports:
 * - `providerCatalogError`: creates stable Russian `AppError` instances for this boundary.
 * - `ProviderCatalogErrorKind`: closed set of catalog failure categories.
 */
import { AppError } from "../app-error.js";
import type { ProviderId } from "./provider-catalog-types.js";
import { PROVIDER_NAMES } from "./provider-failure.js";

export type ProviderCatalogErrorKind =
  | "auth-required"
  | "format-changed"
  | "metadata-response-invalid"
  | "metadata-unavailable"
  | "no-suitable-models"
  | "response-invalid";

export interface ProviderCatalogErrorOptions {
  readonly cause?: unknown;
  readonly details?: Readonly<Record<string, string | number>>;
}

export function providerCatalogError(
  kind: ProviderCatalogErrorKind,
  providerId: ProviderId,
  options: ProviderCatalogErrorOptions = {},
): AppError {
  const name = PROVIDER_NAMES[providerId];
  switch (kind) {
    case "auth-required":
      return new AppError(
        "AGENT_PROVIDER_CATALOG_AUTH_REQUIRED",
        `Чтобы получить список моделей ${name}, нужен ключ`,
        options,
      );
    case "response-invalid":
      return new AppError(
        "AGENT_PROVIDER_CATALOG_RESPONSE_INVALID",
        `${name} ответил, но вместо списка моделей прислал что-то другое`,
        options,
      );
    case "format-changed":
      return new AppError(
        "AGENT_PROVIDER_CATALOG_FORMAT_CHANGED",
        `${name} прислал список моделей без понятных описаний: выбрать из него ничего нельзя`,
        options,
      );
    case "no-suitable-models":
      return new AppError(
        "AGENT_PROVIDER_CATALOG_NO_SUITABLE_MODELS",
        `В списке ${name} для этого ключа нет ни одной модели, которая подходит Osinara`,
        options,
      );
    case "metadata-unavailable":
      return new AppError(
        "AGENT_PROVIDER_METADATA_UNAVAILABLE",
        `${name} не сообщает возможности своих моделей, а открыть справочник models.dev, где они описаны, не удалось`,
        options,
      );
    case "metadata-response-invalid":
      return new AppError(
        "AGENT_PROVIDER_METADATA_RESPONSE_INVALID",
        `Справочник models.dev, где описаны возможности моделей ${name}, прислал непонятный ответ`,
        options,
      );
  }
}
