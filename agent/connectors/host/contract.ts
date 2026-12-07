/**
 * The contract between the core and a connector (#596): what a connector declares as data and what its
 * code gives the core once loaded.
 *
 * Exports:
 * - `ConnectorDeclaration`, `defineConnector`: the data the core reads without running the connector's
 *   code — its name, tables, addresses, notice kinds, secret patterns and infrastructure.
 * - `ConnectorRuntime`, `defineConnectorRuntime`: the parts its `load()` returns.
 * - `ConnectorTool`, `DynamicConnectorTools`, `ConnectorToolZone`, `ConnectorView`: tools and where they show.
 * - `ConnectorCaller`, `ConnectorPresence`: the verified caller a connector learns only from the core.
 * - `InstalledConnector`, `ConnectorModule`: one line of the installed list.
 * - `CONNECTOR_NAME_PATTERN`: what a connector's name may be.
 * - `missingReadingView`: whether a tool shown for reading only lacks its reading actions or view.
 *
 * A connector's name is a permanent key: it enters the binding of sealed secrets, lock keys and logs, so
 * renaming a connector is a migration of live data. A connector never grants itself rights: the core
 * decides where its tools show and re-checks rights at every call; whether a call needs a person's
 * button is the tool's own `approval`, as for any core tool.
 */
import type { ToolDefinition } from "../../runtime/tool.js";
import type { RuntimeRoute } from "../../runtime/server.js";
import type { RuntimeSchedule } from "../../runtime/scheduler.js";
import type { ConversationEnvironment } from "../../lib/conversation-environment.js";
import type { ApprovalMessageInput } from "../../lib/telegram-hitl/approval-message.js";
import type { ConnectorCaller } from "../../lib/connector-caller.js";
import type { TurnPresence } from "../../lib/turn-presence.js";

export const CONNECTOR_NAME_PATTERN = /^[a-z0-9]+$/u;

// The connector's tools carry inputs of their own types; the core only routes them.
type AnyToolDefinition = ToolDefinition<any, any>;

export interface ConnectorDeclaration {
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

/** What a delegated child or a private question (`/me`) sees of a tool: nothing, its reading actions, or all of it. */
export type ConnectorView = "full" | "none" | "read";

interface ConnectorToolBase {
  readonly name: string;
  readonly definition: AnyToolDefinition;
  /** Whether a scheduled run gets the tool. */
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

export interface ConnectorRuntime {
  readonly tools?: readonly ConnectorTool[];
  readonly dynamicTools?: DynamicConnectorTools;
  /** The card of a confirmation, per tool; the core lays it out and keeps the button. */
  readonly approvalCards?: Readonly<Record<string, (input: Record<string, unknown>) => ApprovalMessageInput>>;
  /** Lines of the "Where to go" block per zone, and the guest's line. */
  readonly promptLines?: {
    readonly guest?: string;
    readonly whereToGo?: Readonly<Partial<Record<ConversationEnvironment, string>>>;
  };
  /** Text put before each of the connector's skills. */
  readonly skillPreamble?: string;
  /** Whether the connector's skills may be granted to an external group. */
  readonly skillsInExternalGroups?: boolean;
  readonly serviceSkills?: readonly ConnectorServiceSkill[];
  /** Takes a message of the owner's private chat that matched `secretPatterns`; the message never reaches the model. */
  readonly capture?: { take(message: { readonly text: string; readonly chatId: string; readonly messageId: string }, caller: ConnectorCaller): Promise<void> };
  /** Handlers of `routePaths`, by `METHOD path`. */
  readonly routes?: readonly RuntimeRoute[];
  readonly schedules?: readonly RuntimeSchedule[];
  /** Whether a written reminder shows in the person's external calendar; at most one connector has it. */
  readonly reminderCopy?: (
    auth: { readonly familyId: string; readonly userId: string },
    reminder: { readonly recurrence: unknown; readonly scope: string; readonly status: string },
  ) => Promise<string>;
}

export interface ConnectorModule {
  load(): ConnectorRuntime;
}

export interface InstalledConnector {
  readonly declaration: ConnectorDeclaration;
  /** A literal `import()` of the connector's `runtime.ts`, so a failure of its code is caught at loading. */
  readonly runtime: () => Promise<ConnectorModule>;
}

export function defineConnector(declaration: ConnectorDeclaration): ConnectorDeclaration {
  if (!CONNECTOR_NAME_PATTERN.test(declaration.name)) {
    throw new Error(`AGENT_CONNECTOR_DECLARATION_INVALID: connector name "${declaration.name}" must match ${CONNECTOR_NAME_PATTERN}`);
  }
  if (!declaration.title.trim()) {
    throw new Error(`AGENT_CONNECTOR_DECLARATION_INVALID: connector "${declaration.name}" has no title`);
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
