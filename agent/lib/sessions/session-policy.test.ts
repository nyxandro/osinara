/**
 * Session rotation policy tests.
 *
 * Constructs covered:
 * - `continuationTokenForGeneration`: generation-zero compatibility and isolated successors.
 * - `sessionNeedsRotation`: inactivity, manual, and pending-operation rules; the turn count of a
 *   long conversation never rotates it, history compaction keeps it within the context window.
 * - `failureEndsConversation`: only a failure every next message would repeat starts a new
 *   conversation (#615).
 */
import { describe, expect, it } from "vitest";

import {
  continuationTokenForGeneration,
  failureEndsConversation,
  sessionNeedsRotation,
} from "./session-policy.js";

const NOW = new Date("2026-07-12T12:00:00.000Z");

describe("session rotation policy", () => {
  it("keeps the existing continuation token for generation zero", () => {
    expect(continuationTokenForGeneration("101::", 0)).toBe("101::");
    expect(continuationTokenForGeneration("101::", 1)).toBe("101:::osinara:1");
  });

  it("rotates after inactivity, but not after many turns", () => {
    expect(sessionNeedsRotation({
      completedTurns: 1,
      lastActivityAt: new Date("2026-06-12T11:59:59.999Z"),
      now: NOW,
      pendingOperation: false,
      rotationRequestedAt: null,
    })).toBe(true);
    expect(sessionNeedsRotation({
      completedTurns: 500,
      lastActivityAt: NOW,
      now: NOW,
      pendingOperation: false,
      rotationRequestedAt: null,
    })).toBe(false);
  });

  it("defers every rotation reason while a HITL or OAuth operation is pending", () => {
    expect(sessionNeedsRotation({
      completedTurns: 50,
      lastActivityAt: new Date("2026-01-01T00:00:00.000Z"),
      now: NOW,
      pendingOperation: true,
      rotationRequestedAt: NOW,
    })).toBe(false);
  });

  it("honours an explicit new-context request before automatic thresholds", () => {
    expect(sessionNeedsRotation({
      completedTurns: 2,
      lastActivityAt: NOW,
      now: NOW,
      pendingOperation: false,
      rotationRequestedAt: NOW,
    })).toBe(true);
  });

  // Production, 20 December 2026: every message of a chat failed with the same compaction error and
  // nothing a person could do started a new conversation (#615).
  it.each(["AGENT_COMPACTION_OUTPUT_TOO_LARGE", "AGENT_MODEL_CONTEXT_OVERFLOW"])(
    "starts a new conversation after %s, which the next message would repeat",
    (code) => expect(failureEndsConversation(code)).toBe(true),
  );

  it.each(["AGENT_MODEL_TEMPORARILY_UNAVAILABLE", "AGENT_MODEL_CALL_FAILED", "AGENT_TURN_ACCESS_REVOKED", "AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_FAILED"])(
    "keeps the conversation after %s",
    (code) => expect(failureEndsConversation(code)).toBe(false),
  );
});
