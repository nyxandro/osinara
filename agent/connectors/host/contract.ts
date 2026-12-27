/**
 * The contract between the core and a connector (#596): what a connector declares as data and what its
 * code gives the core once loaded.
 *
 * Exports:
 * - `ConnectorDeclaration`, `defineConnector`: the data the core reads without running the connector's
 *   code — its name, tables, addresses, notice kinds, secret patterns, prompt lines, the closing sentences
 *   of its cards and infrastructure.
 * - `ConnectorRuntime`, `defineConnectorRuntime`: the parts its `load()` returns.
 * - `ConnectorTool`, `DynamicConnectorTools`, `ConnectorToolZone`, `ConnectorView`: tools and where they show.
 * - `ConnectorSchedule`: a minute task; the core runs it under the release's gate and reports its heartbeat.
 * - `ConnectorPromptReader`: who reads a connector's line of the model's instructions.
 * - `PersonalConnection`, `FormerPerson`: what the connector holds for one person, and its removal once the owner
 *   closed their access.
 * - `MailCheck`, `MailCheckProfile`, `MailCheckFailure`: whether new letters match a search, for the scheduler.
 * - `ConnectorCaller`, `ConnectorPresence`: the verified caller a connector learns only from the core.
 * - `InstalledConnector`, `ConnectorModule`: one line of the installed list.
 * - `ConnectorRunnerProfile`: how the sandbox runner starts the connector's own program with a live token.
 * - `CONNECTOR_NAME_PATTERN`: what a connector's name may be.
 * - `BREAKS_A_CARD_LINE`: what a line of a confirmation card may not contain.
 * - `missingReadingView`: whether a tool shown for reading only lacks its reading actions or view.
 *
 * A connector's name is a permanent key: it enters the binding of sealed secrets, lock keys and logs, so
 * renaming a connector is a migration of live data. A connector never grants itself rights: the core
 * decides where its tools show and re-checks rights at every call; whether a call needs a person's
 * button is the tool's own `approval`, as for any core tool.
 */
import type { JsonObject } from "../../runtime/json.js";
import type { ToolDefinition } from "../../runtime/tool.js";
import type { RuntimeRoute } from "../../runtime/server.js";
import type { ConversationEnvironment } from "../../lib/conversation-environment.js";
import type { ApprovalMessageInput } from "../../lib/telegram-hitl/approval-message.js";
import type { ConnectorCaller } from "../../lib/connector-caller.js";
import type { TurnPresence } from "../../lib/turn-presence.js";
import type { ModelFacingError } from "../../lib/model-facing-error.js";
import type { ReminderRecord } from "../../lib/reminders/reminder-record.js";

export const CONNECTOR_NAME_PATTERN = /^[a-z0-9]+$/u;

/** A character that would start a new line of a confirmation card or hide part of it. */
export const BREAKS_A_CARD_LINE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

// The connector's tools carry inputs of their own types; the core only routes them.
type AnyToolDefinition = ToolDefinition<any, any>;

export interface ConnectorDeclaration {
  /**
   * The closing sentences its confirmation cards may end with. Data, so a card shown before the connector
   * failed still loses its promise of execution once it is settled.
   */
  readonly approvalConsequences: readonly string[];
  /** Permanent id, `[a-z0-9]+`. */
  readonly name: string;
  /** The name people read: «Google», «Битрикс24». */
  readonly title: string;
  /** The connector's own tables: the only ones its SQL may name. */
  readonly tables: readonly string[];
  /** Exact HTTP addresses: the core answers them with 503 while the connector is down. */
  readonly routePaths: readonly { readonly method: "GET" | "POST"; readonly path: string }[];
  /** Values of `proactive_delivery_source_kind` the connector writes. */
  readonly noticeKinds: readonly string[];
  /**
   * Its line of the model's "Where to go" block, by who reads it. Data, so while the connector is down the
   * same readers get a line saying it is unavailable instead.
   */
  readonly promptLines: Readonly<Partial<Record<ConnectorPromptReader, string>>>;
  /**
   * Its `mailCheck` and the tool that reads the same mail: a schedule's check may look only where that tool may, so a guest
   * whose owner turned the tool off is not looked after either. Data, so while the connector is down a check is known to be
   * its own and waits.
   */
  readonly mailCheckTool?: string;
  /**
   * Whether it keeps something for one person alone (`personalConnection` of its runtime). Data, so a person's removal
   * while the connector is down is not taken for finished: what it holds of theirs is still there.
   */
  readonly holdsPersonalConnections?: true;
  /** Patterns of the connector's secrets in the owner's private message; kept from the model even while the connector is down. */
  readonly secretPatterns: readonly RegExp[];
  /** What the connector needs outside the agent's code; a test checks it against the infrastructure files. */
  readonly infra: {
    readonly environment: readonly string[];
    readonly nginxLocations: readonly string[];
    readonly programs: readonly string[];
    readonly volumes: readonly string[];
  };
}

export type ConnectorPresence = TurnPresence;
export type { ConnectorCaller };

/** `owner`: the owner's private chat; `member`: a family member's (a guest sees it minus what the owner turned off). */
export type ConnectorToolZone = "family_group" | "member" | "owner";

/** Who reads a trusted chat's "Where to go" block: a tool's zones and a guest, who sees a member's tools. */
export type ConnectorTrustedReader = ConnectorToolZone | "guest";

/** Who reads a connector's line: a trusted chat, or a live turn of an external group, which has no such block. */
export type ConnectorPromptReader = ConnectorTrustedReader | "external_group";

/** What a delegated child or a private question (`/me`) sees of a tool: nothing, its reading actions, or all of it. */
export type ConnectorView = "full" | "none" | "read";

interface ConnectorToolBase {
  readonly name: string;
  readonly definition: AnyToolDefinition;
  /**
   * Whether a scheduled run, and a child it delegates to, gets the tool. A wake-up in a conversation and the turn
   * that brings a background task's result keep the live chat's tools, as the core's own do. A wake-up (`wakeup`)
   * acts as a live turn does (#618); a tool that must not change anything in a background task's result
   * (`scenario`) refuses at the call by `turnPresence`, as Google's do.
   */
  readonly scenario: boolean;
  readonly child: ConnectorView;
  /** Only `none` or `read`: a private question never changes anything. */
  readonly privateQuestion: Exclude<ConnectorView, "full">;
  /** The `action` values that only read; required when a view is `read`. */
  readonly readActions?: readonly string[];
  /** What the model reads of the tool cut to `readActions`; required when a view is `read`. */
  readonly readView?: { readonly description: string; readonly inputSchema: AnyToolDefinition["inputSchema"] };
}

export interface ConnectorTool extends ConnectorToolBase {
  readonly zones: ReadonlySet<ConnectorToolZone>;
}

export type DynamicConnectorTool = ConnectorToolBase;

export interface DynamicConnectorTools {
  /** Every name `build` may return, declared up front so the loader can check them for conflicts. */
  readonly names: readonly string[];
  /** Live check of the caller's link; a throw leaves the step without this connector's tools. */
  build(caller: ConnectorCaller): Promise<readonly DynamicConnectorTool[]>;
}

export interface ConnectorServiceSkill {
  readonly environments: ReadonlySet<ConversationEnvironment>;
  readonly name: string;
  readonly tools: readonly string[];
}

/**
 * A connector's task by the clock. It gives only its work: the core runs the work inside the release's
 * admission gate and writes `AGENT_SCHEDULE_TICK` under `name` once the work completed, so a task can
 * neither skip its heartbeat nor report one for a minute the gate kept it out. A cycle still running skips
 * the next minute.
 */
export interface ConnectorSchedule {
  readonly cron: string;
  readonly name: string;
  run(): Promise<unknown>;
}

/** A person whose access the owner has closed: a removed member or a removed guest (#642). */
export interface FormerPerson {
  readonly familyId: string;
  readonly userId: string;
  /** Their personal workspace, which stays with its data. */
  readonly workspaceId: string;
}

/** What a connector holds for one person alone. */
export interface PersonalConnection {
  /** Whether the person has connected their own account, for the owner's confirmation. */
  exists(person: FormerPerson): Promise<boolean>;
  /**
   * Lets go of it once the person's access is closed. They have no membership by then, so nothing here may ask for
   * their live right. It may run again and must then find nothing to do. The outer service being down must not keep the
   * credentials here; what could not be cleaned there is said in `leftover`, one Russian sentence for the owner.
   */
  close(person: FormerPerson): Promise<{ readonly leftover: string | null }>;
}

/** Whose mailbox a schedule's check looks into: the author's own, or the family's as they may read it (#638). */
export interface MailCheckProfile {
  readonly familyId: string;
  readonly scope: "family" | "personal";
  readonly userId: string;
}

/**
 * Whether new letters match a search, asked by the scheduler without a person or a model. The connector owns the position:
 * the core stores it unread and gives it back. A look must be safe to repeat: until the core has kept the position it
 * returned, the same letters are found again.
 */
export interface MailCheck {
  /**
   * The first look: what matches already is not news. `latest` is one line per letter that came, newest first; without one in
   * the last week, of older ones. `onlyOwnLetters`: the search matched, but only letters the person sent or drafted.
   */
  start(profile: MailCheckProfile, query: string, signal: AbortSignal): Promise<
    | { readonly kind: "ready"; readonly latest: readonly string[]; readonly matchesLastWeek: number; readonly onlyOwnLetters: boolean; readonly position: JsonObject }
    | MailCheckFailure
  >;
  look(profile: MailCheckProfile, query: string, position: JsonObject, signal: AbortSignal): Promise<
    | { readonly kind: "found"; readonly letters: readonly string[]; readonly position: JsonObject; readonly total: number }
    | { readonly kind: "quiet"; readonly position: JsonObject }
    | MailCheckFailure
  >;
  /** A search nothing can be watched by, said to the model; null for a good one. */
  refusal(query: string): ModelFacingError | null;
}

export type MailCheckFailure =
  /**
   * Only the person can bring it back: no account, a withdrawn grant, an account without mail. `detail` says it to the model
   * in Russian when "not connected or expired" would be wrong.
   */
  | { readonly code: string; readonly detail?: string; readonly kind: "access_lost" }
  /** Nobody looked; never the same as "nothing new". */
  | { readonly code: string; readonly kind: "unavailable" };

export interface ConnectorRuntime {
  readonly mailCheck?: MailCheck;
  readonly personalConnection?: PersonalConnection;
  readonly tools?: readonly ConnectorTool[];
  readonly dynamicTools?: DynamicConnectorTools;
  /**
   * The card of a confirmation, per tool; the core lays it out and keeps the button. Its lines carry no
   * line breaks or control characters (a card that has one is refused, never altered), and its
   * consequence is one of the declaration's `approvalConsequences`.
   */
  readonly approvalCards?: Readonly<Record<string, (input: Record<string, unknown>) => ApprovalMessageInput>>;
  /** Text put before each of the connector's skills. */
  readonly skillPreamble?: string;
  /** Whether the connector's skills may be granted to an external group. */
  readonly skillsInExternalGroups?: boolean;
  readonly serviceSkills?: readonly ConnectorServiceSkill[];
  /**
   * Takes a message of the owner's private chat that matched `secretPatterns`; the message never reaches the model.
   * It runs before the queue, so a delivery Telegram repeats (its first answer was lost) brings the same message
   * again: taking the same secret twice must leave the same state.
   */
  readonly capture?: { take(message: { readonly text: string; readonly chatId: string; readonly messageId: string }, caller: ConnectorCaller): Promise<void> };
  /** Handlers of `routePaths`, by `METHOD path`. */
  readonly routes?: readonly RuntimeRoute[];
  readonly schedules?: readonly ConnectorSchedule[];
  /**
   * Whether a written reminder shows in the person's external calendar, as the value of `calendarCopy` in
   * `manage_reminder`'s answer; at most one connector has it.
   */
  readonly reminderCopy?: (
    auth: { readonly familyId: string; readonly userId: string },
    reminder: Pick<ReminderRecord, "recurrence" | "scope" | "status">,
  ) => Promise<string>;
}

export interface ConnectorModule {
  load(): ConnectorRuntime;
}

export interface InstalledConnector {
  readonly declaration: ConnectorDeclaration;
  /** Its folder from the working directory, `agent/connectors/<name>`; its `skills/` and `service-skills/` live there. */
  readonly folder: string;
  /** A literal `import()` of the connector's `runtime.ts`, so a failure of its code is caught at loading. */
  readonly runtime: () => Promise<ConnectorModule>;
}

/**
 * A connector's program in the sandbox runner, in `agent/connectors/<name>/runner-profile.ts`. The runner
 * bundles the file and everything it imports, so the file reaches nothing outside its connector's folder,
 * not even this window except for types. The runner starts each command in a container of its own that
 * sees one workspace, the egress proxy and the token, and removes it afterwards.
 */
export interface ConnectorRunnerProfile {
  /** The program in the sandbox image, under `/opt/osinara/`, a folder model-controlled Bash never sees. */
  readonly binary: string;
  /** Marks the profile's containers, so the runner removes those left behind by a stop. */
  readonly label: string;
  readonly memoryBytes: number;
  readonly nanoCpus: number;
  /** Counts threads, as Docker's limit does. */
  readonly pidsLimit: number;
  /** The environment variable that carries the token to the program. */
  readonly tokenVariable: string;
  /** Throws for a command the connector never allows; the runner calls it again before it starts anything. */
  validate(argv: readonly string[]): void;
  /**
   * The paths of the files a valid command makes the program read and send (#618). The runner accepts a command that
   * names files only when each is a copy the request carries, put by the runner itself under `/attachments`; a profile
   * without it never receives copies.
   */
  attachmentArguments?(argv: readonly string[]): readonly string[];
}

export function defineConnector(declaration: ConnectorDeclaration): ConnectorDeclaration {
  if (!CONNECTOR_NAME_PATTERN.test(declaration.name)) {
    throw new Error(`AGENT_CONNECTOR_DECLARATION_INVALID: connector name "${declaration.name}" must match ${CONNECTOR_NAME_PATTERN}`);
  }
  if (!declaration.title.trim()) {
    throw new Error(`AGENT_CONNECTOR_DECLARATION_INVALID: connector "${declaration.name}" has no title`);
  }
  if (Object.values(declaration.promptLines).some((line) => !line.trim() || /[\n\r\u2028\u2029]/u.test(line))) {
    throw new Error(`AGENT_CONNECTOR_DECLARATION_INVALID: connector "${declaration.name}" has a blank or multi-line prompt line`);
  }
  if (declaration.approvalConsequences.some((sentence) => !sentence.trim() || BREAKS_A_CARD_LINE.test(sentence))) {
    throw new Error(`AGENT_CONNECTOR_DECLARATION_INVALID: connector "${declaration.name}" has a blank or multi-line approval consequence`);
  }
  return declaration;
}

/** A tool shown somewhere for reading only must say which actions read and how the cut tool reads. */
export function missingReadingView(tool: ConnectorToolBase): boolean {
  const readsOnly = tool.child === "read" || tool.privateQuestion === "read";
  return readsOnly && ((tool.readActions ?? []).length === 0 || tool.readView === undefined);
}

export function defineConnectorRuntime(runtime: ConnectorRuntime): ConnectorRuntime {
  return runtime;
}
