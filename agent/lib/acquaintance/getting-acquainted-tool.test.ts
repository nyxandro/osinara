/**
 * `getting_acquainted`: who sees it and what its calls do (#660).
 *
 * Constructs covered:
 * - Only a live private turn of a person who is still new carries the tool: not a group, `/me`, a scenario, a delegated
 *   child, a button confirmation or a person already known; a failed read leaves the surface as it was.
 * - `ask` records the topic under its turn and call; `stop` ends the acquaintance.
 * - A refused `ask`, a broken database and a turn nobody wrote in are ordinary answers through the model's own wrapper: as
 *   errors they would have the model tell the person of a failure.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const repository = vi.hoisted(() => ({ load: vi.fn(), raise: vi.fn(), stop: vi.fn() }));
vi.mock("./acquaintance-repository.js", () => ({ acquaintanceRepository: repository }));

const { withAcquaintanceTool } = await import("./acquaintance-tool-surface.js");
const { default: gettingAcquainted } = await import("../tools/getting_acquainted.js");

const PERSON = { familyId: "family-1", telegramChatId: "700", userId: "user-1" };
const PRIVATE = { familyId: "family-1", telegramChatId: "700", telegramChatType: "private" };

function context(attributes: Record<string, string> = PRIVATE, options: { channel?: string; kind?: string } = {}) {
  const current = { attributes, authenticator: "telegram", principalId: "user-1", principalType: "user" };
  return {
    callId: "call-1",
    channel: { kind: options.channel ?? "telegram" },
    session: { auth: { current, initiator: current }, id: "session-1", turn: { id: "turn-1", kind: options.kind ?? "conversation", sequence: 1 } },
  } as never;
}

describe("getting_acquainted", () => {
  beforeEach(() => {
    for (const method of Object.values(repository)) method.mockReset().mockResolvedValue(undefined);
    repository.load.mockResolvedValue({ available: null, raised: [] });
  });

  it("joins the tools of a new person's private chat", async () => {
    await expect(withAcquaintanceTool(context(), {})).resolves.toHaveProperty("getting_acquainted");
    expect(repository.load).toHaveBeenCalledWith(PERSON, expect.any(Date));
    repository.load.mockResolvedValue(null);
    await expect(withAcquaintanceTool(context(), {})).resolves.toEqual({});
  });

  it.each([
    ["a family group", context({ ...PRIVATE, groupId: "group-1", telegramChatType: "supergroup" })],
    ["a private question", context({ ...PRIVATE, groupId: "group-1", privateQuestion: "true", telegramChatType: "supergroup" })],
    ["a confirmation", context({ ...PRIVATE, telegramApprovalContinuation: "true" })],
    ["a delegated child", context(PRIVATE, { channel: "subagent" })],
  ])("is absent in %s", async (_name, ctx) => {
    await expect(withAcquaintanceTool(ctx, {})).resolves.toEqual({});
    expect(repository.load).not.toHaveBeenCalled();
  });

  it("leaves the turn its other tools when the state cannot be read", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    repository.load.mockRejectedValue(new Error("database down"));
    await expect(withAcquaintanceTool(context(), {})).resolves.toEqual({});
    expect(String(logged.mock.calls[0]![0])).toContain("AGENT_ACQUAINTANCE_UNAVAILABLE");
    logged.mockRestore();
  });

  it("records a topic under its turn and call", async () => {
    repository.raise.mockResolvedValue(true);
    const result = await gettingAcquainted.execute({ about: "в каком городе", action: "ask", topic: "city" }, context());
    expect(repository.raise).toHaveBeenCalledWith(PERSON, { about: "в каком городе", callId: "call-1", topic: "city", turnId: "turn-1" }, expect.any(Date));
    expect(result).toMatchObject({ accepted: true });
  });

  it("ends the acquaintance", async () => {
    await expect(gettingAcquainted.execute({ action: "stop" }, context())).resolves.toMatchObject({ stopped: true });
    expect(repository.stop).toHaveBeenCalledWith("user-1", expect.any(Date));
  });

  it("answers a refusal as the model reads it, without a failure to report", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const tool = (await withAcquaintanceTool(context(), {})).getting_acquainted!;
    const ask = { about: "в каком городе", action: "ask", topic: "city" };
    repository.raise.mockResolvedValue(false);
    await expect(tool.execute(ask, context())).resolves.toMatchObject({ accepted: false });
    expect(logged).not.toHaveBeenCalled();

    repository.raise.mockRejectedValue(new Error("database down"));
    await expect(tool.execute(ask, context())).resolves.toMatchObject({ accepted: false });
    expect(String(logged.mock.calls[0]![0])).toContain("AGENT_ACQUAINTANCE_UNAVAILABLE");
    logged.mockRestore();
  });

  it("does nothing for a call without its words and for a turn nobody wrote in", async () => {
    await expect(gettingAcquainted.execute({ action: "ask", topic: "city" }, context())).rejects.toThrow("AGENT_ACQUAINTANCE_INPUT_INVALID");
    await expect(gettingAcquainted.execute({ action: "stop" }, context(PRIVATE, { kind: "scheduled" }))).resolves.toMatchObject({ stopped: false });
    expect(repository.raise).not.toHaveBeenCalled();
    expect(repository.stop).not.toHaveBeenCalled();
  });
});
