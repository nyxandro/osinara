/**
 * Google Workspace argv and policy refusals.
 *
 * Exports:
 * - `GoogleWorkspaceCommandRefusal`: a command the reviewed allowlist refuses, with the reason and the
 *   correction the model gets.
 * - `validateGoogleWorkspaceArgv`: rejects empty, oversized, and NUL-containing argv.
 * - `googleWorkspaceCommandForbidden`: structured correctable allowlist rejection.
 * - `googleWorkspaceArgumentsTooLarge`: stable HITL presentation-size rejection.
 *
 * The sandbox runner bundles the allowlist and checks every command again, so this file imports nothing:
 * the agent's tools turn a refusal into their model-facing error in `google-workspace-command-check.ts`.
 */
type RefusalCode = "AGENT_GOOGLE_WORKSPACE_ARGUMENTS_TOO_LARGE" | "AGENT_GOOGLE_WORKSPACE_COMMAND_FORBIDDEN";

export class GoogleWorkspaceCommandRefusal extends Error {
  readonly code: RefusalCode;
  readonly reason: string;
  /** What the model changes before it tries again; absent for a refusal it cannot correct. */
  readonly correction: string | null;
  readonly example: Readonly<Record<string, unknown>> | null;

  constructor(input: {
    readonly code: RefusalCode;
    readonly correction: string | null;
    readonly example?: Readonly<Record<string, unknown>>;
    readonly reason: string;
  }) {
    super(`${input.code}: ${input.reason}`);
    this.name = "GoogleWorkspaceCommandRefusal";
    this.code = input.code;
    this.correction = input.correction;
    this.example = input.example ?? null;
    this.reason = input.reason;
  }
}

const MAX_ARGUMENT_COUNT = 128;
const MAX_ARGUMENT_LENGTH = 64 * 1024;

export function googleWorkspaceCommandForbidden(
  reason = "Команда или route отсутствует в проверенном allowlist.",
  correction = "Сверьте trusted skill и передайте API resource и method отдельными аргументами; этот отказ не означает, что OAuth-профиль доступен только для чтения.",
  example?: Readonly<Record<string, unknown>>,
): GoogleWorkspaceCommandRefusal {
  return new GoogleWorkspaceCommandRefusal({
    code: "AGENT_GOOGLE_WORKSPACE_COMMAND_FORBIDDEN",
    correction,
    reason,
    ...(example ? { example } : {}),
  });
}

export function googleWorkspaceArgumentsTooLarge(): GoogleWorkspaceCommandRefusal {
  return new GoogleWorkspaceCommandRefusal({
    code: "AGENT_GOOGLE_WORKSPACE_ARGUMENTS_TOO_LARGE",
    correction: null,
    reason: "Параметры изменения Google Workspace слишком велики для полного показа перед подтверждением",
  });
}

export function validateGoogleWorkspaceArgv(argv: readonly string[]): void {
  if (argv.length === 0) {
    throw googleWorkspaceCommandForbidden(
      "argv пуст.",
      "Передайте непустой argv без имени бинарника gws.",
    );
  }
  if (argv.length > MAX_ARGUMENT_COUNT) {
    throw googleWorkspaceCommandForbidden(
      "argv содержит слишком много элементов.",
      `Сократите argv до ${MAX_ARGUMENT_COUNT} элементов.`,
    );
  }
  for (const argument of argv) {
    if (!argument) {
      throw googleWorkspaceCommandForbidden(
        "argv содержит пустой аргумент.",
        "Удалите пустой элемент и повторите вызов один раз.",
      );
    }
    if (argument.length > MAX_ARGUMENT_LENGTH) {
      throw googleWorkspaceCommandForbidden(
        "Один аргумент превышает допустимый размер.",
        "Сократите JSON payload или фильтр.",
      );
    }
    if (argument.includes("\0")) {
      throw googleWorkspaceCommandForbidden(
        "argv содержит запрещённый NUL.",
        "Удалите NUL из аргумента.",
      );
    }
  }
}
