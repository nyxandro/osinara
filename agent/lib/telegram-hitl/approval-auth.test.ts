/**
 * Auth of a turn resumed by a button: the wake-up mark (#618).
 *
 * Constructs covered:
 * - A button a wake-up in the conversation parked on continues as that wake-up: the auth names its schedule, so the
 *   continuation acts like the wake-up did.
 * - A turn that could offer a reminder still can after its button (#636); one that could not gets no such mark.
 * - Any other parked turn — an ordinary one, a background task's result — gets no such mark.
 */
import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";

import { type ApprovalAuthRow, resolveCurrentApprovalAuth } from "./approval-auth.js";

const FAMILY = "00000000-0000-4000-8000-000000000001";
const OWNER = "00000000-0000-4000-8000-000000000002";
const SCHEDULE = "00000000-0000-4000-8000-000000000003";

const ROW: ApprovalAuthRow = {
  agent_session_id: "agent-session",
  agent_turn_id: "turn-parked",
  application_session_id: "00000000-0000-4000-8000-000000000004",
  expected_telegram_user_id: "101",
  family_id: FAMILY,
  group_id: null,
  owner_user_id: OWNER,
  scope: "personal",
  telegram_chat_id: "101",
  telegram_chat_type: "private",
  telegram_message_id: "55",
  telegram_forum_topic_id: null,
  telegram_message_thread_id: null,
  thread_id: "00000000-0000-4000-8000-000000000005",
};

function client(wakeupScheduleOfTurn: Record<string, string>, offersShown = false) {
  const queries: { params: unknown[]; sql: string }[] = [];
  const fake = {
    queries,
    async query(sql: string, params: unknown[]) {
      queries.push({ params, sql });
      if (sql.includes("FROM users")) return { rows: [{ family_id: FAMILY, role: "owner", user_id: OWNER }] };
      if (sql.includes("FROM agent_schedule_runs")) {
        const scheduleId = wakeupScheduleOfTurn[params[1] as string];
        return { rows: scheduleId === undefined ? [] : [{ schedule_id: scheduleId }] };
      }
      if (sql.includes("FROM agent_turns")) return { rows: [{ shown: offersShown }] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return fake as unknown as PoolClient & { queries: typeof queries };
}

describe("resolveCurrentApprovalAuth", () => {
  it("names the wake-up's schedule when the parked turn was that wake-up's own", async () => {
    const auth = await resolveCurrentApprovalAuth(client({ "turn-parked": SCHEDULE }), ROW);
    expect(auth?.attributes).toMatchObject({ conversationScheduleId: SCHEDULE, telegramApprovalContinuation: "true" });
    // The run itself is over by then: the continuation carries no run to close again.
    expect(auth?.attributes).not.toHaveProperty("conversationScheduleRunId");
  });

  it("names no wake-up for a turn no wake-up ran, such as a background task's result", async () => {
    const auth = await resolveCurrentApprovalAuth(client({}), ROW);
    expect(auth?.attributes).toMatchObject({ telegramApprovalContinuation: "true" });
    expect(auth?.attributes).not.toHaveProperty("conversationScheduleId");
  });

  it("lets the answer after the button offer a reminder only when the parked turn could (#636)", async () => {
    const fake = client({}, true);
    expect((await resolveCurrentApprovalAuth(fake, ROW))?.attributes).toMatchObject({ reminderOffersShown: "true" });
    expect(fake.queries.find((query) => query.sql.includes("FROM agent_turns"))!.params).toEqual(["agent-session", "turn-parked", "reminderOffersShown"]);
    expect((await resolveCurrentApprovalAuth(client({}), ROW))?.attributes).not.toHaveProperty("reminderOffersShown");
  });

  it("looks the wake-up up only within the approval's own family and among conversation wake-ups", async () => {
    const fake = client({ "turn-parked": SCHEDULE });
    await resolveCurrentApprovalAuth(fake, ROW);
    const lookup = fake.queries.find((query) => query.sql.includes("FROM agent_schedule_runs"))!;
    expect(lookup.sql).toContain("execution_context = 'conversation'");
    expect(lookup.sql).toContain("recovery_protocol = 2");
    expect(lookup.params).toEqual(["agent-session", "turn-parked", FAMILY]);
  });

  it("does not look for a wake-up when the button has no parked turn", async () => {
    const fake = client({});
    const auth = await resolveCurrentApprovalAuth(fake, { ...ROW, agent_turn_id: null });
    expect(auth?.attributes).not.toHaveProperty("conversationScheduleId");
    expect(fake.queries.some((query) => query.sql.includes("FROM agent_schedule_runs"))).toBe(false);
  });
});
