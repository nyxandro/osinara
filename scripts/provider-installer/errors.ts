/**
 * Provider installer error contract.
 *
 * Exports:
 * - `InstallerError`: stable code, what went wrong in Russian, and an optional next action.
 * - `CANCELLED_CODE` / `isCancellation`: the person stopped the program; never a failure to discuss.
 * - `isInstallerError`: safe CLI-boundary narrowing for expected failures.
 * - `describeError`: the text a person sees, with the deepest known cause; never a stack trace.
 */
export interface InstallerErrorOptions extends ErrorOptions {
  /** What the person should do now, one or two Russian sentences. */
  readonly hint?: string;
}

export class InstallerError extends Error {
  public readonly code: string;
  public readonly hint: string | undefined;

  public constructor(code: string, message: string, options?: InstallerErrorOptions) {
    super(`${code}: ${message}`, options);
    this.name = "InstallerError";
    this.code = code;
    this.hint = options?.hint;
  }

  /** The Russian sentence without the code prefix. */
  public get explanation(): string {
    return this.message.slice(this.code.length + 2);
  }
}

export const CANCELLED_CODE = "OSINARA_INSTALL_CANCELLED";

export function isCancellation(error: unknown): error is InstallerError {
  return error instanceof InstallerError && error.code === CANCELLED_CODE;
}

export function isInstallerError(error: unknown): error is InstallerError {
  return error instanceof InstallerError;
}

export interface ErrorDescription {
  readonly code: string;
  /** Explanations from the outermost to the innermost installer error, without repetitions. */
  readonly explanations: readonly string[];
  readonly hint: string | undefined;
}

const UNEXPECTED_CODE = "OSINARA_CLI_OPERATION_FAILED";

/**
 * A wrapped cause is what the person can act on ("порт 443 занят"), so every installer error of the
 * chain is shown and the innermost hint and code win. Foreign errors stay in the log: their text is
 * English and technical.
 */
export function describeError(error: unknown): ErrorDescription {
  const chain: InstallerError[] = [];
  const visited = new Set<unknown>();
  for (let current = error; current instanceof Error && !visited.has(current); current = current.cause) {
    visited.add(current);
    if (isInstallerError(current)) chain.push(current);
  }
  if (chain.length === 0) {
    return { code: UNEXPECTED_CODE, explanations: ["Операция завершилась непредвиденной ошибкой"], hint: undefined };
  }
  const innermostHint = chain.filter((entry) => entry.hint !== undefined).at(-1)?.hint;
  return {
    code: chain[chain.length - 1]!.code,
    explanations: [...new Set(chain.map((entry) => entry.explanation))],
    hint: innermostHint,
  };
}
