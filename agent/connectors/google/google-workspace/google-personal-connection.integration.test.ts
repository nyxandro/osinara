/**
 * One person's own Google after the owner closed their access (#642), over PostgreSQL.
 *
 * Constructs covered:
 * - The account, its tokens, the open consent link and the `gws` profile go though the person has no membership any more.
 * - Another person's account stays.
 * - Google being unreachable leaves only the reminders' calendar, and the owner is told; the tokens go all the same.
 * - A repeat finds nothing to do.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const removeProfile = vi.hoisted(() => vi.fn());
vi.mock("./google-workspace-profile-store.js", () => ({ googleWorkspaceProfileStore: { remove: removeProfile } }));

import { closeDatabase, database } from "../../../lib/database.js";
import { calendarMirrorRepository } from "../calendar-mirror/calendar-mirror-repository.js";
import type { GoogleIntegrationAuthorization } from "./google-integration-contract.js";
import { googleIntegrationRepository } from "./google-integration-repository.js";
import { googlePersonalConnection } from "./google-personal-connection.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;
const encryptionKey = Buffer.alloc(32, 9).toString("base64");

async function one(sql: string, values: readonly unknown[] = []): Promise<string> {
  return (await database().query<{ id: string }>(sql, [...values])).rows[0]!.id;
}

async function connected(familyId: string, name: string): Promise<GoogleIntegrationAuthorization> {
  const userId = await one("INSERT INTO users (telegram_user_id, display_name) VALUES ($1, $1) RETURNING id", [name]);
  await database().query("INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'member')", [familyId, userId]);
  const workspaceId = await one("INSERT INTO workspaces (family_id, owner_user_id, scope) VALUES ($1, $2, 'personal') RETURNING id", [familyId, userId]);
  const auth = { familyId, role: "member" as const, scope: "personal" as const, telegramUserId: name, userId, workspaceId };
  const state = `state-of-${name}-with-at-least-32-bytes-in-it`;
  await googleIntegrationRepository.createAuthorization(auth, { expiresAt: new Date("2099-01-01T00:00:00Z"), rawState: state });
  await googleIntegrationRepository.completeAuthorization(await googleIntegrationRepository.claimAuthorization(state, new Date()), {
    accessToken: "access", accessTokenExpiresAt: new Date("2099-01-01T00:00:00Z"), displayName: `${name}@example.com`, encryptionKey,
    externalAccountId: `google-${name}`, refreshToken: "refresh", scopes: ["scope"],
  }, async () => undefined);
  await googleIntegrationRepository.createAuthorization(auth, { expiresAt: new Date("2099-01-01T00:00:00Z"), rawState: `${state}-again` });
  return auth;
}

describeWithDatabase("a former person's Google", () => {
  beforeEach(async () => {
    await database().query("TRUNCATE oauth_authorizations, integration_accounts, families, users CASCADE");
    vi.clearAllMocks();
    removeProfile.mockResolvedValue(undefined);
  });
  afterAll(async () => closeDatabase());

  it("goes without a live right, tokens and open link included, and touches nobody else's", async () => {
    const familyId = await one("INSERT INTO families (name) VALUES ('Семья') RETURNING id");
    const gone = await connected(familyId, "gone");
    const staying = await connected(familyId, "staying");
    await expect(googlePersonalConnection.exists(gone)).resolves.toBe(true);
    await database().query("DELETE FROM family_memberships WHERE user_id = $1", [gone.userId]);

    await expect(googlePersonalConnection.close(gone)).resolves.toEqual({ leftover: null });
    await expect(googlePersonalConnection.close(gone)).resolves.toEqual({ leftover: null });

    await expect(googlePersonalConnection.exists(gone)).resolves.toBe(false);
    await expect(googlePersonalConnection.exists(staying)).resolves.toBe(true);
    expect(removeProfile).toHaveBeenCalledWith(gone.workspaceId);
    expect(removeProfile).not.toHaveBeenCalledWith(staying.workspaceId);
    const open = await database().query("SELECT actor_user_id FROM oauth_authorizations WHERE status = 'pending'");
    expect(open.rows).toEqual([{ actor_user_id: staying.userId }]);
    expect((await database().query("SELECT 1 FROM integration_credentials")).rowCount).toBe(1);
  });

  it("deletes the tokens though the calendar could not be removed from Google, and says what is left", async () => {
    const familyId = await one("INSERT INTO families (name) VALUES ('Семья') RETURNING id");
    const gone = await connected(familyId, "gone");
    await calendarMirrorRepository.setCalendar(gone.workspaceId, "reminders@group.calendar.google.com");
    await database().query("DELETE FROM family_memberships WHERE user_id = $1", [gone.userId]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    // The test environment has no Google configuration, so the calendar's removal fails before any request.
    const closed = await googlePersonalConnection.close(gone);
    logged.mockRestore();

    expect(closed.leftover).toContain("Календарь напоминаний");
    await expect(googlePersonalConnection.exists(gone)).resolves.toBe(false);
    expect((await calendarMirrorRepository.profile(gone.workspaceId))?.state).toBe("active");
  });
});
