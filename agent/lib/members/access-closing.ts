/**
 * What has to stop once a person's access is closed: a removed member's or a removed guest's (#642).
 *
 * Exports:
 * - `ClosedPerson`, `AccessClosing`: who it was, and what is left for the owner.
 * - `AccessClosingDependencies`, `createAccessClosing`: the steps over injected parts; for tests.
 * - `closePersonAccess`: the production steps.
 * - `connectedServices`: the titles of the services a person has connected themselves, for the owner to see beforehand.
 *
 * Key constructs:
 * - The membership is gone before anything here runs, so every new message, press or step is refused already. These
 *   steps end what had begun: an answer being written, a background task, a card in the family group, a program left in
 *   a sandbox, the person's own connected services.
 * - Each step stands alone: a failure is logged, named to the owner and stops no other step. Every step finds nothing to
 *   do the second time, so repeating the removal finishes what failed.
 * - Turns and tasks stop before the sandboxes, or a step still under way would open the sandbox again.
 * - The family group's sandbox stops too: it is shared, and a program the person left running there would live on for as
 *   long as the family uses the group. Files stay.
 */
import { FAILED_CONNECTORS, LOADED_CONNECTORS } from "../../connectors/loaded-connectors.js";
import type { FormerPerson, PersonalConnection } from "../../connectors/host/contract.js";
import { apiKeyPublisher } from "../api-keys/api-key-projection.js";
import { backgroundTaskRepository } from "../background-tasks/background-task-repository.js";
import { database } from "../database.js";
import { errorCauseFields } from "../error-cause.js";
import { stopTurnsWithoutAccess } from "../running-turns.js";
import { stopSandboxThreads } from "../telegram-group-policy-repository.js";
import { withdrawPersonApprovals } from "../telegram-hitl/approval-withdrawal.js";

export interface ClosedPerson {
  readonly familyId: string;
  readonly telegramUserId: string;
  readonly userId: string;
}

export interface AccessClosing {
  /** What an outer service kept, one Russian sentence each. */
  readonly leftovers: readonly string[];
  /** Steps that failed, in Russian; repeating the removal runs them again. */
  readonly unfinished: readonly string[];
}

export interface AccessClosingDependencies {
  /** Titles of the services that are down and may keep something of the person: their part stays unfinished. */
  readonly unavailableServices: readonly string[];
  readonly connections: readonly { readonly connection: PersonalConnection; readonly title: string }[];
  personalWorkspace(person: ClosedPerson): Promise<string | null>;
  publishApiKeys(): Promise<void>;
  stopBackgroundTasks(person: ClosedPerson): Promise<void>;
  stopSandboxes(person: ClosedPerson): Promise<void>;
  stopTurns(): Promise<unknown>;
  withdrawApprovals(person: ClosedPerson): Promise<unknown>;
}

async function former(dependencies: Pick<AccessClosingDependencies, "personalWorkspace">, person: ClosedPerson): Promise<FormerPerson | null> {
  const workspaceId = await dependencies.personalWorkspace(person);
  return workspaceId === null ? null : { familyId: person.familyId, userId: person.userId, workspaceId };
}

export function createAccessClosing(dependencies: AccessClosingDependencies) {
  return async function closeAccess(person: ClosedPerson): Promise<AccessClosing> {
    const leftovers: string[] = [];
    const unfinished: string[] = [];
    const step = async (name: string, label: string, work: () => Promise<unknown>): Promise<void> => {
      try {
        await work();
      } catch (error) {
        console.error(JSON.stringify({ code: "AGENT_ACCESS_CLOSING_STEP_FAILED", step: name, userId: person.userId, ...errorCauseFields(error) }));
        unfinished.push(label);
      }
    };
    await step("turns", "остановить идущие ответы", dependencies.stopTurns);
    await step("background_tasks", "остановить фоновые задачи", () => dependencies.stopBackgroundTasks(person));
    await step("approvals", "снять карточки, ждущие кнопки", () => dependencies.withdrawApprovals(person));
    await Promise.all([
      step("sandboxes", "остановить программы в песочнице", () => dependencies.stopSandboxes(person)),
      step("api_keys", "закрыть ключи API", dependencies.publishApiKeys),
      ...dependencies.connections.map(({ connection, title }) => step(`connection:${title}`, `отключить ${title}`, async () => {
        const target = await former(dependencies, person);
        if (target === null) return;
        const { leftover } = await connection.close(target);
        if (leftover !== null) leftovers.push(leftover);
      })),
    ]);
    unfinished.push(...dependencies.unavailableServices.map((title) => `отключить ${title} (сейчас не работает)`));
    return { leftovers, unfinished };
  };
}

async function personalWorkspace(person: Pick<ClosedPerson, "familyId" | "userId">): Promise<string | null> {
  const found = await database().query<{ id: string }>(
    "SELECT id::text FROM workspaces WHERE family_id = $1 AND owner_user_id = $2 AND scope = 'personal'",
    [person.familyId, person.userId],
  );
  return found.rows[0]?.id ?? null;
}

async function stopBackgroundTasks(person: ClosedPerson): Promise<void> {
  const tasks = await database().query<{ id: string }>(
    `SELECT id::text FROM background_tasks
      WHERE family_id = $1 AND author_user_id = $2 AND state IN ('queued', 'running', 'waiting_answer', 'stopping')`,
    [person.familyId, person.userId],
  );
  for (const task of tasks.rows) await backgroundTaskRepository.requestStop(task.id, new Date());
}

/** The person's own sessions and the family groups'; one retired long ago has no container left. */
async function stopSandboxes(person: ClosedPerson): Promise<void> {
  const sessions = await database().query<{ thread_id: string }>(
    `SELECT DISTINCT session.thread_id::text
       FROM conversation_sessions AS session
       LEFT JOIN telegram_groups AS chat ON chat.id = session.group_id
      WHERE session.family_id = $1 AND (session.owner_user_id = $2 OR chat.type = 'family_private')
        AND (session.retired_at IS NULL OR session.retired_at > now() - interval '1 day')`,
    [person.familyId, person.userId],
  );
  await stopSandboxThreads(sessions.rows.map((session) => session.thread_id));
}

const CONNECTIONS = LOADED_CONNECTORS.flatMap(({ declaration, runtime }) =>
  runtime.personalConnection === undefined ? [] : [{ connection: runtime.personalConnection, title: declaration.title }]);

export const closePersonAccess = createAccessClosing({
  connections: CONNECTIONS,
  personalWorkspace,
  publishApiKeys: async () => { await apiKeyPublisher.publish(); },
  stopBackgroundTasks,
  stopSandboxes,
  stopTurns: stopTurnsWithoutAccess,
  unavailableServices: FAILED_CONNECTORS.flatMap(({ declaration }) => declaration.holdsPersonalConnections ? [declaration.title] : []),
  withdrawApprovals: withdrawPersonApprovals,
});

export async function connectedServices(person: Pick<ClosedPerson, "familyId" | "userId">): Promise<string[]> {
  const workspaceId = await personalWorkspace(person);
  if (workspaceId === null) return [];
  const checked = await Promise.all(CONNECTIONS.map(async ({ connection, title }) =>
    await connection.exists({ familyId: person.familyId, userId: person.userId, workspaceId }) ? [title] : []));
  return checked.flat();
}
