import { describe, expect, it } from "vitest";

import type { SessionAuthContext, SessionTurn } from "../runtime/context.js";
import type { TurnKind } from "../runtime/turn/turn-types.js";
import { turnPresence } from "./turn-presence.js";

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
    ["an isolated scenario run", session({ attributes: { scheduledRunId: "run" }, kind: "scheduled" })],
    ["a wake-up in the conversation", session({ attributes: { conversationScheduleRunId: "run" }, kind: "wakeup" })],
    ["the turn that brings a background task's result", session({ attributes: { backgroundTaskEventId: "event" } })],
    ["a button pressed inside a scenario, under the presser's auth", session({ kind: "scheduled" })],
    ["a button pressed inside a wake-up", session({ kind: "wakeup" })],
    ["a scenario's continuation known by its initiator", session({ initiator: { scheduledRunId: "run" } })],
  ])("is scenario in %s", (_name, turn) => {
    expect(turnPresence(turn)).toBe("scenario");
  });

  it.each([
    ["a delegated child", session({ parent: true })],
    ["a background task's own turn", session({ attributes: { backgroundTaskId: "task" } })],
    ["a button pressed inside a delegated child", session({ kind: "scheduled", parent: true })],
    ["a background task started from a scenario", session({ attributes: { backgroundTaskId: "task", scheduledRunId: "run" } })],
  ])("is delegated in %s, before any scenario mark", (_name, turn) => {
    expect(turnPresence(turn)).toBe("delegated");
  });
});
