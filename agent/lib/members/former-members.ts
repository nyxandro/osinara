/**
 * People whose access the owner has closed, as the Telegram entry sees them (#642).
 *
 * Exports:
 * - `isFormerMember`: whether this Telegram account was removed from the given family, or from any.
 * - `accessWasClosed`: whether a person without access now had it before, as a member or as a guest.
 * - `forgetRemoval`: the mark goes when the owner lets the person back; true when there was one.
 */
import type { PoolClient } from "pg";

import { database } from "../database.js";

type Queryable = Pick<PoolClient, "query">;

export async function isFormerMember(telegramUserId: string, familyId: string, client: Queryable = database()): Promise<boolean> {
  const found = await client.query(
    `SELECT 1 FROM former_family_members AS former JOIN users AS person ON person.id = former.user_id
      WHERE person.telegram_user_id = $1 AND former.family_id = $2`,
    [telegramUserId, familyId],
  );
  return found.rowCount !== 0;
}

export async function accessWasClosed(telegramUserId: string): Promise<boolean> {
  const found = await database().query(
    `SELECT 1 FROM users AS person
      WHERE person.telegram_user_id = $1
        AND (EXISTS (SELECT 1 FROM former_family_members AS former WHERE former.user_id = person.id)
          OR EXISTS (SELECT 1 FROM guest_accounts AS guest WHERE guest.user_id = person.id AND guest.status = 'revoked'))`,
    [telegramUserId],
  );
  return found.rowCount !== 0;
}

export async function forgetRemoval(client: Queryable, input: { readonly familyId: string; readonly userId: string }): Promise<boolean> {
  const forgotten = await client.query("DELETE FROM former_family_members WHERE family_id = $1 AND user_id = $2", [input.familyId, input.userId]);
  return forgotten.rowCount !== 0;
}
