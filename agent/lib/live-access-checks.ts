/**
 * Live checks of who may act on what, for code outside the core's own tables (#596).
 *
 * Exports:
 * - `workspaceGrant`: whether a person may use a personal or family workspace now, and their family role;
 *   holds the workspace and membership rows for the caller's transaction.
 * - `familyRole`: a person's current role in a family, or null.
 * - `lockWorkspace`: holds a workspace row for update in the caller's transaction; false when it is gone.
 * - `workspaceActors`: per workspace, its family, scope, owner and the member who acts for it — the owner of
 *   a personal workspace, the family's owner for a family one.
 * - `existingWorkspaceId`: the id of a person's or a family's workspace, without creating it.
 * - `activeGroup`: a registered group that is still connected, with its current title, or null.
 * - `familyGroup`: a family's registered group by its Telegram chat id, connected or not, or null.
 * - `recordAuditEvent`: one row of the family's audit journal.
 *
 * The queries are the ones the first connector ran against these tables itself, moved here so a connector
 * touches only its own tables. Each answers a fact; what is refused and with which words stays with the caller.
 */
import type { Pool, PoolClient } from "pg";

import { database } from "./database.js";
import type { FamilyRole } from "./family-access.js";

type Queryable = Pick<Pool | PoolClient, "query">;

export type PersonOrFamilyScope = "family" | "personal";

export interface WorkspaceActor {
  readonly familyId: string;
  readonly scope: PersonOrFamilyScope;
  readonly ownerUserId: string | null;
  /** Null when nobody holds the role any more, such as a removed member's personal workspace. */
  readonly actor: { readonly role: FamilyRole; readonly telegramUserId: string; readonly userId: string } | null;
}

export async function workspaceGrant(
  tx: PoolClient,
  input: { readonly familyId: string; readonly userId: string; readonly workspaceId: string },
): Promise<{ readonly familyRole: FamilyRole; readonly scope: PersonOrFamilyScope } | null> {
  const result = await tx.query<{ owner_user_id: string | null; role: FamilyRole; scope: PersonOrFamilyScope }>(
    `SELECT workspace.owner_user_id, workspace.scope, membership.role
     FROM workspaces AS workspace
     JOIN family_memberships AS membership
       ON membership.family_id = workspace.family_id AND membership.user_id = $2
     WHERE workspace.id = $1 AND workspace.family_id = $3
       AND workspace.scope IN ('personal', 'family')
     FOR SHARE OF workspace, membership`,
    [input.workspaceId, input.userId, input.familyId],
  );
  const row = result.rows[0];
  if (!row) return null;
  // A personal workspace belongs to its owner alone; a family one to every member.
  if (row.scope === "personal" && row.owner_user_id !== input.userId) return null;
  return { familyRole: row.role, scope: row.scope };
}

export async function familyRole(client: Queryable, familyId: string, userId: string): Promise<FamilyRole | null> {
  const result = await client.query<{ role: FamilyRole }>(
    "SELECT role FROM family_memberships WHERE family_id = $1 AND user_id = $2",
    [familyId, userId],
  );
  return result.rows[0]?.role ?? null;
}

export async function lockWorkspace(tx: PoolClient, workspaceId: string): Promise<boolean> {
  const result = await tx.query("SELECT id FROM workspaces WHERE id = $1 FOR UPDATE", [workspaceId]);
  return result.rows.length > 0;
}

export async function workspaceActors(workspaceIds: readonly string[]): Promise<ReadonlyMap<string, WorkspaceActor>> {
  if (workspaceIds.length === 0) return new Map();
  const result = await database().query<{
    actor_role: FamilyRole | null;
    actor_telegram_user_id: string | null;
    actor_user_id: string | null;
    family_id: string;
    id: string;
    owner_user_id: string | null;
    scope: PersonOrFamilyScope;
  }>(
    `SELECT workspace.id, workspace.family_id, workspace.scope, workspace.owner_user_id,
            actor.user_id AS actor_user_id, actor.role AS actor_role,
            actor_user.telegram_user_id AS actor_telegram_user_id
     FROM workspaces AS workspace
     LEFT JOIN LATERAL (
       SELECT membership.user_id, membership.role FROM family_memberships AS membership
       WHERE membership.family_id = workspace.family_id
         AND CASE WHEN workspace.scope = 'personal' THEN membership.user_id = workspace.owner_user_id
                  ELSE membership.role = 'owner' END
       ORDER BY membership.created_at, membership.user_id
       LIMIT 1
     ) AS actor ON true
     LEFT JOIN users AS actor_user ON actor_user.id = actor.user_id
     WHERE workspace.id = ANY($1::uuid[]) AND workspace.scope IN ('personal', 'family')`,
    [workspaceIds],
  );
  return new Map(result.rows.map((row) => [row.id, {
    actor: row.actor_user_id && row.actor_role && row.actor_telegram_user_id
      ? { role: row.actor_role, telegramUserId: row.actor_telegram_user_id, userId: row.actor_user_id }
      : null,
    familyId: row.family_id,
    ownerUserId: row.owner_user_id,
    scope: row.scope,
  }]));
}

export async function existingWorkspaceId(
  input: { readonly familyId: string; readonly scope: PersonOrFamilyScope; readonly userId: string },
): Promise<string | null> {
  const result = await database().query<{ id: string }>(
    `SELECT id FROM workspaces
     WHERE family_id = $1 AND scope::text = $2 AND ($2 = 'family' OR owner_user_id = $3)`,
    [input.familyId, input.scope, input.userId],
  );
  return result.rows[0]?.id ?? null;
}

type GroupType = "external" | "family_private";

export async function activeGroup(
  groupId: string,
): Promise<{ readonly familyId: string; readonly telegramChatId: string; readonly title: string; readonly type: GroupType } | null> {
  const result = await database().query<{ family_id: string; telegram_chat_id: string; title: string; type: GroupType }>(
    "SELECT family_id, telegram_chat_id, title, type FROM telegram_groups WHERE id = $1 AND disconnected_at IS NULL",
    [groupId],
  );
  const row = result.rows[0];
  return row ? { familyId: row.family_id, telegramChatId: row.telegram_chat_id, title: row.title, type: row.type } : null;
}

export interface FamilyGroup {
  readonly groupId: string;
  readonly telegramChatId: string;
  readonly title: string;
  readonly type: GroupType;
  /** False while the owner keeps the group disconnected (#465). */
  readonly connected: boolean;
}

export async function familyGroup(familyId: string, telegramChatId: string): Promise<FamilyGroup | null> {
  const result = await database().query<{ id: string; telegram_chat_id: string; title: string; type: GroupType; connected: boolean }>(
    `SELECT id, telegram_chat_id, title, type, disconnected_at IS NULL AS connected
     FROM telegram_groups WHERE family_id = $1 AND telegram_chat_id = $2`,
    [familyId, telegramChatId],
  );
  const row = result.rows[0];
  return row
    ? { connected: row.connected, groupId: row.id, telegramChatId: row.telegram_chat_id, title: row.title, type: row.type }
    : null;
}

export async function recordAuditEvent(
  tx: PoolClient,
  event: {
    readonly actorUserId: string | null;
    readonly eventType: string;
    readonly familyId: string;
    readonly metadata: Readonly<Record<string, unknown>>;
    readonly subjectId: string | null;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_events (family_id, actor_user_id, event_type, subject_id, metadata)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [event.familyId, event.actorUserId, event.eventType, event.subjectId, JSON.stringify(event.metadata)],
  );
}
