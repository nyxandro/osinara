/**
 * Shared provider installer contracts.
 *
 * Exports:
 * - Address, provider, normalized model, Telegram and release asset types.
 * - `PromptAdapter`, `InstallerOutput`, `ProgressReporter`: everything the person sees goes through
 *   these three, so a web page can replace the terminal without touching the installation itself.
 * - `InstallLog`: the redacted log file behind the screen.
 * - `HostCommandRunner`: the bounded subprocess boundary modules receive instead of importing it.
 */
/**
 * `domain`: the person's own name; `sslip`: a free name made of the server's IP; `ip`: the bare IP with
 * our own certificate, uploaded to Telegram, for when the free name gets no certificate.
 */
export type AddressKind = "domain" | "sslip" | "ip";
/** `managed`: installer runs its own Traefik; `external`: an existing host proxy publishes Osinara. */
export type TlsMode = "managed" | "external";
export type ModelProvider = "deepseek" | "minimax" | "neuraldeep" | "opencode-go" | "openrouter";
export type ModelProtocol = "anthropic-messages" | "openai-chat-completions";
export type ReasoningEffort =
  | "max"
  | "xhigh"
  | "high"
  | "medium"
  | "low"
  | "minimal";
export type ReasoningSelection =
  | { readonly type: "none" }
  | { readonly effort: ReasoningEffort; readonly type: "effort" }
  | { readonly mode: "adaptive" | "enabled"; readonly type: "enabled" };
export type ReasoningSelectionMarker = "unavailable" | "automatic-single" | "explicit";

/** Catalog callbacks must return complete installer-ready metadata without null capability fields. */
export interface NormalizedModel {
  readonly contextWindowTokens: number;
  readonly defaultReasoningOption: ReasoningSelection | null;
  readonly displayName: string;
  /** Announced shutdown date, `YYYY-MM-DD`. */
  readonly expiresOn?: string;
  readonly id: string;
  /** Worth showing first, by the provider's own data. */
  readonly isRecommended?: boolean;
  readonly maxOutputTokens: number;
  readonly priceUsdPerMillionTokens?: { readonly input: number; readonly output: number };
  readonly protocol: ModelProtocol;
  readonly reasoningOptions: readonly ReasoningSelection[];
  readonly restriction?: "free-daily-limit" | "trains-on-requests";
  readonly supportsImageInput: boolean;
  readonly supportsTools: true;
}

export type ListModels = (
  provider: ModelProvider,
  apiKey: string,
) => Promise<readonly NormalizedModel[]>;
export type ValidateModel = (
  provider: ModelProvider,
  apiKey: string,
  model: NormalizedModel,
  reasoning: ReasoningSelection | null,
) => Promise<void>;
export type ValidateGroq = (apiKey: string) => Promise<void>;

export interface PublicIpv4Source {
  id: string;
  observe: () => Promise<string>;
}

export interface PromptOption<T extends string> {
  readonly label: string;
  readonly value: T;
}

/** One selectable entry of a long list; `label` is searched together with `value`. */
export interface SearchOption<T extends string> extends PromptOption<T> {
  /** Short right-hand note: price, "видит картинки", an expiry warning. */
  readonly note?: string;
}

/**
 * Questions to the person. An invalid answer never rejects: the adapter explains and asks again.
 * `validate` returns the Russian explanation of what is wrong, or null when the answer is fine; it may
 * be asynchronous (a live key check). Rejects only with OSINARA_INSTALL_CANCELLED (Ctrl+C) or when
 * `validate` itself throws.
 */
export interface PromptAdapter {
  confirm: (message: string, options?: { readonly defaultAnswer?: boolean }) => Promise<boolean>;
  /** Echoes one `*` per typed or pasted character. Resolves to "" only when `optional` and skipped. */
  secret: (message: string, options?: {
    readonly optional?: boolean;
    /** What Enter without an answer means for an optional question; "пропустить" by default. */
    readonly skipMeaning?: string;
    readonly validate?: (value: string) => Promise<string | null> | string | null;
  }) => Promise<string>;
  select: <T extends string>(
    message: string,
    options: readonly PromptOption<T>[],
    settings?: { readonly defaultValue?: T },
  ) => Promise<T>;
  /** Shows `recommended` numbered; a number picks, any other text searches `all`. */
  searchSelect: <T extends string>(message: string, lists: {
    readonly all: readonly SearchOption<T>[];
    readonly recommended: readonly SearchOption<T>[];
    readonly recommendedTitle: string;
  }) => Promise<T>;
  /** Resolves to "" only when `optional` and skipped. */
  text: (message: string, options?: {
    readonly optional?: boolean;
    readonly skipMeaning?: string;
    readonly validate?: (value: string) => Promise<string | null> | string | null;
  }) => Promise<string>;
}

/** Plain lines for the person, in Russian; every line is also written to the install log. */
export interface InstallerOutput {
  readonly heading: (text: string) => void;
  readonly info: (text: string) => void;
  readonly success: (text: string) => void;
  readonly warning: (text: string) => void;
  /** Prints an error through `describeError`: what happened, the real cause, what to do. */
  readonly failure: (error: unknown) => void;
}

export interface StepHandle {
  /** Replaces the text after the step title, e.g. "412 из 1000 МБ". Safe to call many times a second. */
  readonly update: (detail: string) => void;
}

export interface ProgressReporter {
  /** Runs one visible step: title at once, live details and elapsed time, then a check mark or a cross. */
  readonly step: <T>(title: string, run: (step: StepHandle) => Promise<T>) => Promise<T>;
}

/** Append-only technical log, mode 0600, English codes; secrets are redacted before they are written. */
export interface InstallLog {
  readonly path: string;
  readonly write: (event: string, details?: Readonly<Record<string, unknown>>) => void;
  /** Registers a literal secret value that must never reach the file. */
  readonly redact: (secret: string) => void;
}

export type HostCommandRunner = (input: {
  readonly args: readonly string[];
  readonly command: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly stdin?: Buffer;
  readonly timeoutMs: number;
}) => Promise<Buffer>;

export interface TelegramGetMeSuccess {
  ok: true;
  result: {
    id: number;
    is_bot: boolean;
    username?: string;
  };
}

export interface TelegramGetMeFailure {
  ok: false;
  description?: string;
}

export type TelegramGetMeResponse = TelegramGetMeSuccess | TelegramGetMeFailure;
export type GetTelegramMe = (token: string) => Promise<TelegramGetMeResponse>;

export interface ReleaseAssets {
  archive: Uint8Array;
  archiveSha256: string;
  version: string;
}

export interface InternalSecrets {
  invitationSigningSecret: string;
  postgresPassword: string;
  sandboxApiKeyEncryptionKey: string;
  telegramWebhookSecretToken: string;
}

export interface OwnerBootstrapOutput {
  code: "OSINARA_OWNER_BOOTSTRAP_READY";
  expiresAt: string;
  url: string;
}
