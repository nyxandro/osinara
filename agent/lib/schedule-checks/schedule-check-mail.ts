/**
 * A schedule's check as a mail search (#638).
 *
 * Exports:
 * - `createMailCheckRunner`, `runMailCheck`: one look through the connector that has the mailbox.
 * - `createMailCheckStart`, `startMailCheck`: the first look, before the check is saved.
 *
 * Key constructs:
 * - The mailbox follows from the schedule: a personal one looks into its author's, one of the family's group into the
 *   family's. The model never names it.
 * - A check looks only where the mail tool of that chat may: the owner may have turned it off for a guest, and a check that
 *   went on reading would be wider than what the agent itself can read.
 * - The core knows a connector only by its slot; one that failed to load leaves its checks waiting, their position kept.
 */
import { FAILED_CONNECTORS, LOADED_CONNECTORS } from "../../connectors/loaded-connectors.js";
import type { ConnectorDeclaration, MailCheck, MailCheckProfile } from "../../connectors/host/contract.js";
import type { JsonObject } from "../../runtime/json.js";
import { loadGuestAccessPolicy } from "../guests/guest-repository.js";
import { ModelFacingError } from "../model-facing-error.js";
import { cutToCodeUnits } from "../unicode-text.js";
import { SCHEDULE_CHECK_MAIL_TIMEOUT_MILLISECONDS, SCHEDULE_CHECK_OUTPUT_MAX_LENGTH, type ScheduleCheckResult } from "./schedule-check-contract.js";

/** `check` is null while the connector is down. */
export interface MailCheckProvider {
  readonly check: MailCheck | null;
  readonly title: string;
  readonly tool: string;
}

interface Dependencies {
  readonly guestPolicy: (familyId: string) => Promise<{ readonly active: boolean; readonly disabledTools: ReadonlySet<string> } | null>;
  readonly provider: MailCheckProvider | null;
}

const NO_PROVIDER = "AGENT_SCHEDULE_CHECK_MAIL_UNAVAILABLE";
const TOOL_OFF = "AGENT_SCHEDULE_CHECK_MAIL_TOOL_OFF";

async function toolAllowed(dependencies: Dependencies, provider: MailCheckProvider, familyId: string): Promise<boolean> {
  const guest = await dependencies.guestPolicy(familyId);
  return guest === null || (guest.active && !guest.disabledTools.has(provider.tool));
}

/** The letters as the run reads them; a pile is cut to what the database holds, and its size is still said. */
function described(letters: readonly string[], total: number): string {
  const shown: string[] = [];
  let length = 0;
  for (const letter of letters) {
    const line = cutToCodeUnits(letter, 600);
    if (length + line.length + 1 > SCHEDULE_CHECK_OUTPUT_MAX_LENGTH - 100) break;
    shown.push(line);
    length += line.length + 1;
  }
  return [`new letters: ${total}`, ...shown, ...(shown.length < total ? [`and ${total - shown.length} more`] : [])].join("\n");
}

export type MailCheckRunner = (profile: MailCheckProfile, query: string, position: JsonObject | null) => Promise<ScheduleCheckResult>;

export function createMailCheckRunner(dependencies: Dependencies): MailCheckRunner {
  return async (profile, query, position) => {
    const { provider } = dependencies;
    if (provider === null || provider.check === null) return { errorCode: NO_PROVIDER, kind: "unavailable" };
    if (!await toolAllowed(dependencies, provider, profile.familyId)) return { errorCode: TOOL_OFF, kind: "access_lost" };
    const signal = AbortSignal.timeout(SCHEDULE_CHECK_MAIL_TIMEOUT_MILLISECONDS);
    if (position === null) {
      const started = await provider.check.start(profile, query, signal);
      return started.kind === "ready" ? { kind: "quiet", position: started.position } : { errorCode: started.code, kind: started.kind };
    }
    const look = await provider.check.look(profile, query, position, signal);
    switch (look.kind) {
      case "found": return { kind: "found", output: described(look.letters, look.total), position: look.position };
      case "quiet": return look;
      default: return { errorCode: look.code, kind: look.kind };
    }
  };
}

function refused(code: string, reason: string, correction: string, category: "authorization" | "dependency"): ModelFacingError {
  return new ModelFacingError({ category, code, correction, reason, retryable: category === "dependency", sideEffectStatus: "not_started" });
}

export interface StartedMailCheck {
  readonly latest: readonly string[];
  readonly matchesLastWeek: number;
  readonly position: JsonObject;
}

export function createMailCheckStart(dependencies: Dependencies) {
  return async function startCheck(profile: MailCheckProfile, query: string): Promise<StartedMailCheck> {
    const { provider } = dependencies;
    if (provider === null) {
      throw refused(NO_PROVIDER, "Почта к этому боту не подключается, следить за письмами нечем", "Не ставьте check с mail; скажите об этом человеку.", "authorization");
    }
    if (provider.check === null) {
      throw refused(NO_PROVIDER, `${provider.title} сейчас не работает, проверка почты не поставлена`, "Скажите об этом человеку и предложите поставить её позже.", "dependency");
    }
    if (!await toolAllowed(dependencies, provider, profile.familyId)) {
      throw refused(TOOL_OFF, "Владелец выключил здесь инструмент почты, поэтому следить за письмами нельзя", "Скажите об этом человеку.", "authorization");
    }
    const refusal = provider.check.refusal(query);
    if (refusal !== null) throw refusal;
    const started = await provider.check.start(profile, query, AbortSignal.timeout(SCHEDULE_CHECK_MAIL_TIMEOUT_MILLISECONDS));
    if (started.kind === "ready") return started;
    throw started.kind === "access_lost"
      ? refused(started.code, `К почте нет доступа: аккаунт ${provider.title} не подключён или доступ истёк`, "Предложите человеку подключить аккаунт, потом поставьте проверку заново.", "authorization")
      : refused(started.code, `${provider.title} сейчас не отвечает, проверка почты не поставлена`, "Повторите вызов один раз; если снова не вышло, скажите человеку и предложите поставить её позже.", "dependency");
  };
}

function installedProvider(): MailCheckProvider | null {
  const loaded = LOADED_CONNECTORS.find(({ runtime }) => runtime.mailCheck !== undefined);
  const of = (declaration: ConnectorDeclaration, check: MailCheck | null) => ({ check, title: declaration.title, tool: declaration.mailCheckTool! });
  if (loaded !== undefined) return of(loaded.declaration, loaded.runtime.mailCheck!);
  const down = FAILED_CONNECTORS.find(({ declaration }) => declaration.mailCheckTool !== undefined);
  return down === undefined ? null : of(down.declaration, null);
}

const PRODUCTION: Dependencies = { guestPolicy: (familyId) => loadGuestAccessPolicy(familyId), provider: installedProvider() };

export const runMailCheck = createMailCheckRunner(PRODUCTION);
export const startMailCheck = createMailCheckStart(PRODUCTION);
