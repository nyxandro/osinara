import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionAuthContext } from "../runtime/context.js";

const guestPolicy = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("./guests/guest-policy.js", () => ({
  guestPolicyFor: vi.fn(async () => guestPolicy.value),
}));

const { connectorCaller, privateChatCaller } = await import("./connector-caller.js");
const { guestPolicyFor } = await import("./guests/guest-policy.js");

const FAMILY = "00000000-0000-4000-8000-000000000001";
const USER = "00000000-0000-4000-8000-000000000002";
const GROUP = "00000000-0000-4000-8000-000000000003";

const PRIVATE_OWNER: SessionAuthContext = {
  attributes: {
    familyId: FAMILY,
    memoryScopes: ["personal", "family"],
    role: "owner",
    telegramActorId: "42",
    telegramActorKind: "telegram_user",
    telegramChatId: "42",
    telegramChatType: "private",
    telegramUserId: "42",
  },
  authenticator: "telegram",
  principalId: USER,
  principalType: "user",
};

function ctx(current: SessionAuthContext, options: { initiator?: SessionAuthContext; parent?: boolean } = {}) {
  const turn = { id: "turn", sequence: 1 };
  return {
    session: {
      auth: { current, initiator: options.initiator ?? null },
      turn,
      ...(options.parent ? { parent: { callId: "call", rootSessionId: "root", sessionId: "parent", turn } } : {}),
    },
  };
}

function withAttributes(base: SessionAuthContext, attributes: Record<string, string | readonly string[]>, drop: string[] = []) {
  const merged: Record<string, string | readonly string[]> = { ...base.attributes, ...attributes };
  for (const key of drop) delete merged[key];
  return { ...base, attributes: merged };
}

beforeEach(() => {
  guestPolicy.value = null;
});

describe("connectorCaller", () => {
  it("gives the owner's private turn as the verified owner, live", async () => {
    await expect(connectorCaller(ctx(PRIVATE_OWNER))).resolves.toEqual({
      author: { isFamilyOwner: true, telegramUserId: "42", userId: USER },
      familyId: FAMILY,
      presence: "live",
      role: "owner",
      userId: USER,
      zone: "private",
    });
  });

  it("names a family member and a guest apart from the owner, and reads no guest policy for the owner", async () => {
    const member = withAttributes(PRIVATE_OWNER, { role: "member" });
    await expect(connectorCaller(ctx(member))).resolves.toMatchObject({ role: "member", zone: "private" });
    // A guest is a member of their own family of one.
    guestPolicy.value = { familyId: FAMILY, policy: { disabledTools: [] } };
    await expect(connectorCaller(ctx(member))).resolves.toMatchObject({ role: "guest", zone: "private" });
    vi.mocked(guestPolicyFor).mockClear();
    await expect(connectorCaller(ctx(PRIVATE_OWNER))).resolves.toMatchObject({ role: "owner" });
    expect(guestPolicyFor).not.toHaveBeenCalled();
  });

  it("gives a family group with its group and no personal workspace owner", async () => {
    const family = withAttributes(PRIVATE_OWNER, {
      groupId: GROUP, groupType: "family_private", memoryScopes: ["family"], role: "member", telegramChatType: "supergroup",
    });
    await expect(connectorCaller(ctx(family))).resolves.toMatchObject({
      groupId: GROUP, role: "member", userId: USER, zone: "family",
    });
  });

  it("gives an external group as the group, without the person's account", async () => {
    const external = withAttributes(PRIVATE_OWNER, {
      groupId: GROUP, groupType: "external", memoryScopes: ["group"], role: "external", telegramChatType: "supergroup",
    });
    const caller = await connectorCaller(ctx(external));
    expect(caller).toMatchObject({ groupId: GROUP, role: "group", zone: "external" });
    expect(caller.userId).toBeUndefined();
    expect(caller.author).toEqual({ isFamilyOwner: false, telegramUserId: "42" });
  });

  it("gives an accountless participant of an external group no author account", async () => {
    const participant: SessionAuthContext = {
      attributes: {
        familyId: FAMILY, groupId: GROUP, groupType: "external", memoryScopes: ["group"], role: "external",
        telegramActorId: "-100500", telegramActorKind: "telegram_channel", telegramChatId: "-100", telegramChatType: "supergroup",
      },
      authenticator: "telegram",
      principalId: "telegram-channel:-100500",
      principalType: "service",
    };
    const caller = await connectorCaller(ctx(participant));
    expect(caller).toMatchObject({ role: "group", zone: "external" });
    expect(caller.author).toBeUndefined();
  });

  it("carries the scenario of an isolated run, also into a continuation under the presser's auth", async () => {
    const run = withAttributes(PRIVATE_OWNER, { scheduleId: "schedule", scheduleTitle: "Утренний разбор", scheduledRunId: "run" });
    const scenario = { kind: "schedule", runId: "run", scheduleId: "schedule", title: "Утренний разбор" };
    await expect(connectorCaller(ctx(run))).resolves.toMatchObject({ presence: "scenario", scenario });
    await expect(connectorCaller(ctx(PRIVATE_OWNER, { initiator: run }))).resolves.toMatchObject({ presence: "scenario", scenario });
  });

  it("carries a wake-up's schedule as a wake-up, without a title, acting like a live turn (#618)", async () => {
    const wakeup = withAttributes(PRIVATE_OWNER, { conversationScheduleId: "schedule", conversationScheduleRunId: "run" });
    await expect(connectorCaller(ctx(wakeup))).resolves.toMatchObject({
      presence: "wakeup", scenario: { kind: "wakeup", runId: "run", scheduleId: "schedule", title: null },
    });
  });

  it("gives a background task's result turn no scenario, though nobody is there", async () => {
    const result = withAttributes(PRIVATE_OWNER, { backgroundTaskEventId: "event" });
    const caller = await connectorCaller(ctx(result));
    expect(caller.presence).toBe("scenario");
    expect(caller.scenario).toBeUndefined();
  });

  it("is delegated in a child turn", async () => {
    await expect(connectorCaller(ctx(PRIVATE_OWNER, { parent: true }))).resolves.toMatchObject({ presence: "delegated" });
  });

  it("refuses a turn whose trust zone is not proven", async () => {
    const broken = withAttributes(PRIVATE_OWNER, {}, ["memoryScopes"]);
    await expect(connectorCaller(ctx(broken))).rejects.toMatchObject({ code: "AGENT_CONVERSATION_ENVIRONMENT_INVALID" });
  });
});

describe("privateChatCaller", () => {
  beforeEach(() => { guestPolicy.value = null; });

  it("gives the sender of a private message as their own private turn would", async () => {
    await expect(privateChatCaller({ familyId: FAMILY, role: "owner", userId: USER }, "42")).resolves.toEqual({
      author: { isFamilyOwner: true, telegramUserId: "42", userId: USER },
      familyId: FAMILY,
      presence: "live",
      role: "owner",
      userId: USER,
      zone: "private",
    });
  });

  it("names a guest apart from a member of a family", async () => {
    guestPolicy.value = { familyId: FAMILY, policy: {} };

    await expect(privateChatCaller({ familyId: FAMILY, role: "member", userId: USER }, "42")).resolves.toMatchObject({ role: "guest" });
  });
});
