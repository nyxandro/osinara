/**
 * A key typed by a person and checked while the question is still open.
 *
 * Exports:
 * - `KeyVerdict`: what the live check said about a key.
 * - `examineKey`: runs a check and turns its failure into a verdict.
 * - `askCheckedKey`: asks until the service recognises the key; other failures are left to the caller.
 * - `isKeyRejection`: whether a failure means that the key itself is wrong.
 */
import { PROVIDER_FAILURE_CODES } from "../../agent/lib/provider-catalog/provider-failure.js";
import type { InstallLog, PromptAdapter } from "./contracts.js";
import { describeError, isCancellation, isInstallerError } from "./errors.js";

export type KeyVerdict<T> =
  | { readonly kind: "checked"; readonly result: T }
  | { readonly error: unknown; readonly kind: "failed" };

/** Keys travel in an HTTP header and in a quoted line of `.env`: visible ASCII without quotes. */
const KEY_PATTERN = /^[\u0021-\u007e]+$/u;
const QUOTES_PATTERN = /['"]/u;

export function isKeyRejection(error: unknown): boolean {
  return isInstallerError(error) && error.code === PROVIDER_FAILURE_CODES["key-rejected"];
}

export async function examineKey<T>(check: () => Promise<T>): Promise<KeyVerdict<T>> {
  try {
    return { kind: "checked", result: await check() };
  } catch (error) {
    if (isCancellation(error)) throw error;
    return { error, kind: "failed" };
  }
}

function explain(error: unknown): string {
  const { explanations, hint } = describeError(error);
  return [...explanations, ...(hint === undefined ? [] : [hint])].join(". ");
}

/** Resolves to null only when an optional question was skipped. */
export async function askCheckedKey<T>(options: {
  readonly check: (key: string) => Promise<T>;
  readonly log: InstallLog;
  readonly message: string;
  readonly optional?: boolean;
  readonly skipMeaning?: string;
  readonly prompts: PromptAdapter;
}): Promise<{ readonly key: string; readonly verdict: KeyVerdict<T> } | null> {
  const verdicts = new Map<string, KeyVerdict<T>>();
  const key = await options.prompts.secret(options.message, {
    optional: options.optional ?? false,
    ...(options.skipMeaning === undefined ? {} : { skipMeaning: options.skipMeaning }),
    validate: async (value) => {
      if (!KEY_PATTERN.test(value) || QUOTES_PATTERN.test(value)) {
        return "В ключе не бывает пробелов, кавычек и русских букв. Скопируйте его ещё раз целиком.";
      }
      options.log.redact(value);
      const verdict = await examineKey(() => options.check(value));
      verdicts.set(value, verdict);
      // Only a wrong key is a wrong answer; with a broken network the same key may be fine in a minute.
      return verdict.kind === "failed" && isKeyRejection(verdict.error) ? explain(verdict.error) : null;
    },
  });
  if (key === "") return null;
  return { key, verdict: verdicts.get(key) ?? await examineKey(() => options.check(key)) };
}
