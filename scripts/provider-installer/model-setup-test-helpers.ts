/**
 * A person at the terminal, for tests of the model conversation.
 *
 * Exports:
 * - `scriptedConversation`: answers questions in order and records what was shown; like the real prompt
 *   adapter it repeats a question whose answer did not pass validation.
 * - `installerFailure`: a provider failure as the live adapters report it.
 * - `catalogModel`: a complete model with targeted overrides.
 */
import type {
  InstallerOutput,
  InstallLog,
  NormalizedModel,
  ProgressReporter,
  PromptAdapter,
  PromptOption,
  SearchOption,
} from "./contracts.js";
import { describeError, InstallerError } from "./errors.js";

export interface AskedQuestion {
  readonly defaultValue?: string;
  readonly kind: "search" | "secret" | "select";
  readonly options?: readonly string[];
  readonly recommended?: readonly string[];
}

export interface ScriptedConversation {
  readonly asked: readonly AskedQuestion[];
  readonly dependencies: {
    readonly log: InstallLog;
    readonly output: InstallerOutput;
    readonly progress: ProgressReporter;
    readonly prompts: PromptAdapter;
  };
  readonly failures: readonly string[];
  readonly redacted: readonly string[];
  readonly remarks: readonly string[];
  /** Everything printed, except the questions themselves. */
  readonly shown: readonly string[];
  readonly unusedAnswers: () => readonly string[];
}

export function scriptedConversation(answers: readonly string[]): ScriptedConversation {
  const remaining = [...answers];
  const asked: AskedQuestion[] = [];
  const failures: string[] = [];
  const redacted: string[] = [];
  const remarks: string[] = [];
  const shown: string[] = [];
  const nextAnswer = (question: AskedQuestion): string => {
    asked.push(question);
    const answer = remaining.shift();
    if (answer === undefined) throw new Error(`Unexpected question: ${JSON.stringify(question)}`);
    return answer;
  };
  const pick = <T extends string>(question: AskedQuestion, options: readonly PromptOption<T>[]): T => {
    const answer = nextAnswer(question);
    const value = answer === "" ? question.defaultValue : answer;
    const option = options.find((candidate) => candidate.value === value);
    if (option === undefined) throw new Error(`No option ${value} in ${JSON.stringify(question)}`);
    return option.value;
  };
  const values = (options: ReadonlyArray<SearchOption<string>>): string[] => options.map(({ value }) => value);

  return {
    asked,
    dependencies: {
      log: { path: "/tmp/test.log", redact: (secret) => redacted.push(secret), write: () => undefined },
      output: {
        failure: (error) => failures.push(describeError(error).code),
        heading: (text) => shown.push(text),
        info: (text) => shown.push(text),
        success: (text) => shown.push(text),
        warning: (text) => shown.push(text),
      },
      progress: { step: async (_title, run) => await run({ update: () => undefined }) },
      prompts: {
        confirm: () => Promise.reject(new Error("The conversation has no yes/no questions")),
        searchSelect: async (_message, { all, recommended }) => pick({
          kind: "search",
          options: values(all),
          recommended: values(recommended),
        }, all),
        secret: async (_message, { optional = false, validate } = {}) => {
          for (;;) {
            const answer = nextAnswer({ kind: "secret" });
            if (answer === "" && optional) return answer;
            const remark = await validate?.(answer) ?? null;
            if (remark === null) return answer;
            remarks.push(remark);
          }
        },
        select: async (_message, options, settings) => pick({
          defaultValue: settings?.defaultValue,
          kind: "select",
          options: values(options),
        }, options),
        text: () => Promise.reject(new Error("The conversation has no free text questions")),
      },
    },
    failures,
    redacted,
    remarks,
    shown,
    unusedAnswers: () => remaining,
  };
}

export function installerFailure(code: string): InstallerError {
  return new InstallerError(code, "Поставщик отказал", { hint: "Сделайте что-нибудь." });
}

export function catalogModel(overrides: Partial<NormalizedModel> = {}): NormalizedModel {
  return {
    contextWindowTokens: 200_000,
    defaultReasoningOption: null,
    displayName: "Model One",
    id: "vendor/one",
    maxOutputTokens: 8_000,
    protocol: "openai-chat-completions",
    reasoningOptions: [],
    supportsImageInput: true,
    supportsTools: true,
    ...overrides,
  };
}
