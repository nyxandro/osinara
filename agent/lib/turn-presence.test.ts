import { describe, expect, it } from "vitest";

import type { SessionAuthContext, SessionTurn } from "../runtime/context.js";
import type { TurnKind } from "../runtime/turn/turn-types.js";
import { resolvePresence, turnPresence } from "./turn-presence.js";

const PRIVATE: SessionAuthContext = {
  attributes: {
    familyId: "00000000-0000-4000-8000-000000000001",
    memoryScopes: ["personal", "family"],
    role: "owner",
    telegramActorId: "42",
    telegramActorKind: "telegram_user",
    telegramChatId: "42",
    telegramChatType: "private",
    telegramUserId: "42",
  },
  authenticator: "telegram",
  principalId: "00000000-0000-4000-8000-000000000002",
  principalType: "user",
};

function session(input: {
  attributes?: Record<string, string>;
  initiator?: Record<string, string>;
  kind?: TurnKind;
  parent?: boolean;
}) {
  const turn: SessionTurn = { id: "turn", sequence: 1, ...(input.kind === undefined ? {} : { kind: input.kind }) };
  return {
    auth: {
      current: { ...PRIVATE, attributes: { ...PRIVATE.attributes, ...input.attributes } },
      initiator: input.initiator === undefined ? null : { ...PRIVATE, attributes: { ...PRIVATE.attributes, ...input.initiator } },
    },
    turn,
    ...(input.parent ? { parent: { callId: "call", rootSessionId: "root", sessionId: "parent", turn } } : {}),
  };
}

describe("turnPresence", () => {
  it("is live in the owner's ordinary private turn", () => {
    expect(turnPresence(session({}))).toBe("live");
  });

  it.each([
    ["a wake-up in the conversation", session({ attributes: { conversationScheduleRunId: "run" }, kind: "wakeup" })],
    // The continuation is rebuilt from the parked button: it names the wake-up's schedule, not its closed run.
    ["a wake-up continued after a button press", session({
      attributes: { conversationScheduleId: "schedule", telegramApprovalContinuation: "true" },
      kind: "wakeup",
    })],
  ])("is wakeup in %s: the person's own task, continued without them", (_name, turn) => {
    expect(turnPresence(turn)).toBe("wakeup");
  });

  it.each([
    ["an isolated scenario run", session({ attributes: { scheduledRunId: "run" }, kind: "scheduled" })],
    ["the turn that brings a background task's result", session({ attributes: { backgroundTaskEventId: "event" } })],
    ["a background task's result, which runs as a wake-up kind of turn", session({
      attributes: { backgroundTaskEventId: "event" },
      kind: "wakeup",
    })],
    ["a button pressed inside a scenario, under the presser's auth", session({ kind: "scheduled" })],
    ["a button pressed inside a wake-up kind of turn that names no wake-up", session({
      attributes: { telegramApprovalContinuation: "true" },
      kind: "wakeup",
    })],
    ["a scenario's continuation known by its initiator", session({ initiator: { scheduledRunId: "run" } })],
  ])("is scenario in %s", (_name, turn) => {
    expect(turnPresence(turn)).toBe("scenario");
  });

  it("does not take a schedule mark outside a button's continuation for a wake-up", () => {
    expect(turnPresence(session({ attributes: { conversationScheduleId: "schedule" }, kind: "wakeup" }))).toBe("scenario");
    expect(turnPresence(session({ attributes: { conversationScheduleId: "schedule" } }))).toBe("live");
  });

  it.each([
    ["a delegated child", session({ parent: true })],
    ["a background task's own turn", session({ attributes: { backgroundTaskId: "task" } })],
    ["a button pressed inside a delegated child", session({ kind: "scheduled", parent: true })],
    ["a background task started from a scenario", session({ attributes: { backgroundTaskId: "task", scheduledRunId: "run" } })],
    ["a child delegated from a wake-up", session({ attributes: { conversationScheduleRunId: "run" }, kind: "wakeup", parent: true })],
  ])("is delegated in %s, before any scenario mark", (_name, turn) => {
    expect(turnPresence(turn)).toBe("delegated");
  });
});

describe("resolvePresence", () => {
  function context(input: Parameters<typeof session>[0], channelKind = "telegram") {
    return { channel: { kind: channelKind }, session: session(input) } as never;
  }

  it("names a wake-up before the step, so its connectors show the same tools as a live turn", () => {
    expect(resolvePresence(context({ attributes: { conversationScheduleRunId: "run" }, kind: "wakeup" }))).toBe("wakeup");
    expect(resolvePresence(context({
      attributes: { conversationScheduleId: "schedule", telegramApprovalContinuation: "true" },
      kind: "wakeup",
    }))).toBe("wakeup");
  });

  it("keeps a background task's result and an isolated run a scenario, and a child delegated", () => {
    expect(resolvePresence(context({ attributes: { backgroundTaskEventId: "event" }, kind: "wakeup" }))).toBe("scenario");
    expect(resolvePresence(context({ attributes: { scheduledRunId: "run" }, kind: "scheduled" }))).toBe("scenario");
    expect(resolvePresence(context({ attributes: { conversationScheduleRunId: "run" } }, "subagent"))).toBe("delegated");
  });
});
