/**
 * A schedule's check as a Bash script in the sandbox of its chat (#638).
 *
 * Exports:
 * - `SCRIPT_TOOL_OFF_CODE`: a script where Bash is turned off.
 * - `ScriptCheckTarget`: whose script it is and the chat's sandbox it runs in.
 * - `runCheckScript`: runs a script in a given sandbox and says what it means against what was already reported.
 * - `createScriptCheckRunner`: the same for a target, in its chat's sandbox.
 * - `scriptCheckProcess`: the sandbox command that runs a script under its own timeout.
 *
 * Key constructs:
 * - Empty output means nothing happened yet, printed text is the event, a non-zero exit is a broken script. A failure is
 *   never read as "nothing yet", so a broken script cannot pass for silence.
 * - The same output is reported once: the position is its digest, and a look that prints nothing clears it. A condition
 *   that stays true would otherwise wake the agent at every look, and a separate run cannot rewrite its own script.
 * - The script travels in an environment variable: the model's text is never spliced into a shell line, and GNU `timeout`
 *   ends it gently instead of the runner removing the chat's container. Its output is cut at the source, before the
 *   runner's own limit, which would remove the container together with whatever the chat's turn runs in it.
 * - The sandbox is opened by the same factory as a turn's, from the same verified identity of the chat, so the script gets
 *   exactly the folders and network a Bash call of that chat would get. A thrown error means it could not run at all.
 */
import { createHash } from "node:crypto";

import type { SessionAuth, SessionAuthContext } from "../../runtime/context.js";
import type { JsonObject } from "../../runtime/json.js";
import type { RuntimeSandboxSession, SandboxSession } from "../../runtime/sandbox/types.js";
import { SCHEDULE_TIMEZONE_ATTRIBUTE } from "../chat-clock/chat-timezone.js";
import type { LiveConversationSession } from "../conversation-wakeups/conversation-live-session.js";
import { cutToCodeUnits, replaceUnpairedSurrogates } from "../unicode-text.js";
import { SCHEDULE_CHECK_OUTPUT_MAX_LENGTH, SCHEDULE_CHECK_SCRIPT_TIMEOUT_SECONDS, type ScheduleCheckResult } from "./schedule-check-contract.js";

export const SCRIPT_CHECK_DETAIL_MAX_LENGTH = 1_500;
/** The owner turned Bash off for this guest: a script is no way round it. */
export const SCRIPT_TOOL_OFF_CODE = "AGENT_SCHEDULE_CHECK_SCRIPT_TOOL_OFF";
const SCRIPT_VARIABLE = "OSINARA_CHECK_COMMAND";
// Far above what the model is shown, far below the runner's limit.
const STREAM_MAX_BYTES = 65_536;
// GNU timeout's exit status when the time limit was reached.
const TIMED_OUT_EXIT_CODE = 124;
// A writer killed by a closed pipe: here, the script printed more than the stream allows.
const BROKEN_PIPE_EXIT_CODE = 141;
const TRUNCATED_MARKER = "\n[output truncated]";
// The script ends itself through GNU timeout. This only bounds a runner that stopped answering, and it counts from
// before the container may still have to start: cancelling makes the runner remove the container, which must never cut a
// working script short.
const RUNNER_SILENCE_MILLISECONDS = (SCHEDULE_CHECK_SCRIPT_TIMEOUT_SECONDS + 180) * 1_000;

export interface ScriptCheckTarget {
  readonly authorUserId: string;
  readonly familyId: string;
  readonly groupId: string | null;
  readonly role: "member" | "owner" | "recovery_owner";
  readonly sandbox: LiveConversationSession;
  readonly scope: "family" | "personal";
  readonly script: string;
  readonly telegramChatId: string;
  readonly telegramChatType: "group" | "private" | "supergroup";
  /** The schedule's zone, for a person who has saved none: the script then runs on the clock it was written on. */
  readonly timezone: string;
}

// PostgreSQL text cannot hold NUL, and a script may print anything.
function storable(text: string): string {
  return replaceUnpairedSurrogates(text.replaceAll("\u0000", "")).trim();
}

function head(text: string): string {
  return text.length <= SCHEDULE_CHECK_OUTPUT_MAX_LENGTH
    ? text
    : `${cutToCodeUnits(text, SCHEDULE_CHECK_OUTPUT_MAX_LENGTH - TRUNCATED_MARKER.length)}${TRUNCATED_MARKER}`;
}

/** The end of a long error, where the cause is. */
function tail(text: string): string {
  return text.length <= SCRIPT_CHECK_DETAIL_MAX_LENGTH
    ? text
    : replaceUnpairedSurrogates(text.slice(text.length - SCRIPT_CHECK_DETAIL_MAX_LENGTH));
}

function failureDetail(exitCode: number, stderr: string, stdout: string): string {
  // The runner's own timeout note names its outer limit, not the script's, so it is replaced here.
  if (exitCode === TIMED_OUT_EXIT_CODE) return `the script ran longer than ${SCHEDULE_CHECK_SCRIPT_TIMEOUT_SECONDS} s and was stopped`;
  if (exitCode === BROKEN_PIPE_EXIT_CODE) return `the script printed more than ${STREAM_MAX_BYTES} bytes or lost its output pipe`;
  return tail(stderr === "" ? stdout : stderr);
}

function digest(output: string): string {
  return createHash("sha256").update(output).digest("hex");
}

export function readScriptCheck(
  result: { readonly exitCode: number; readonly stderr: string; readonly stdout: string },
  position: JsonObject | null,
): ScheduleCheckResult {
  const stdout = storable(result.stdout);
  if (result.exitCode !== 0) {
    return {
      detail: `exit code ${result.exitCode}: ${failureDetail(result.exitCode, storable(result.stderr), stdout)}`,
      errorCode: result.exitCode === TIMED_OUT_EXIT_CODE ? "AGENT_SCHEDULE_CHECK_TIMED_OUT" : "AGENT_SCHEDULE_CHECK_FAILED",
      kind: "broken",
    };
  }
  if (stdout === "") return { kind: "quiet", position: null };
  const reported = { digest: digest(stdout) };
  return position?.digest === reported.digest
    ? { kind: "quiet", position }
    : { kind: "found", output: head(stdout), position: reported };
}

export function scriptCheckProcess(script: string): { command: string; env: Record<string, string> } {
  return {
    command: `set -o pipefail; timeout --signal=TERM --kill-after=5s ${SCHEDULE_CHECK_SCRIPT_TIMEOUT_SECONDS} ` +
      `bash -c "$${SCRIPT_VARIABLE}" 2> >(head -c ${STREAM_MAX_BYTES} >&2) | head -c ${STREAM_MAX_BYTES}`,
    env: { [SCRIPT_VARIABLE]: script },
  };
}

export async function runCheckScript(
  sandbox: Pick<SandboxSession, "run">,
  script: string,
  position: JsonObject | null,
): Promise<ScheduleCheckResult> {
  const process = scriptCheckProcess(script);
  const result = await sandbox.run({
    abortSignal: AbortSignal.timeout(RUNNER_SILENCE_MILLISECONDS),
    command: process.command,
    env: process.env,
  });
  return readScriptCheck(result, position);
}

/** The identity a turn of the chat carries, as far as its sandbox mounts depend on it. */
function chatAuth(target: ScriptCheckTarget): SessionAuthContext {
  const family = target.scope === "family";
  return {
    attributes: {
      applicationSessionId: target.sandbox.applicationSessionId,
      familyId: target.familyId,
      ...(family && target.groupId !== null ? { groupId: target.groupId, groupType: "family_private" } : {}),
      memoryScopes: family ? ["family"] : ["personal", "family"],
      role: target.role,
      sandboxSessionId: target.sandbox.sandboxSessionId,
      [SCHEDULE_TIMEZONE_ATTRIBUTE]: target.timezone,
      telegramChatId: target.telegramChatId,
      telegramChatType: target.telegramChatType,
    },
    authenticator: "telegram",
    principalId: target.authorUserId,
    principalType: "user",
  };
}

export type ScriptCheckRunner = (target: ScriptCheckTarget, position: JsonObject | null) => Promise<ScheduleCheckResult>;

export function createScriptCheckRunner(dependencies: {
  openSandbox(session: { readonly auth: SessionAuth; readonly id: string }): Promise<RuntimeSandboxSession>;
}): ScriptCheckRunner {
  return async (target, position) => {
    const auth = chatAuth(target);
    const sandbox = await dependencies.openSandbox({ auth: { current: auth, initiator: auth }, id: target.sandbox.agentSessionId });
    return await runCheckScript(sandbox, target.script, position);
  };
}
