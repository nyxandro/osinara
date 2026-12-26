/**
 * Tool results on the clock of the chat.
 *
 * Constructs covered:
 * - A result, a tool's own projection and a result that carries a person's messages name local moments.
 * - What a command, a file or a page printed stays letter for letter, and an unknown zone changes nothing.
 * - The zone is read only when a tool has answered.
 * - A database that fails on the zone never turns a done action into an error: the model would do it again.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { findUserTimezone } = vi.hoisted(() => ({ findUserTimezone: vi.fn() }));
vi.mock("../current-time-repository.js", () => ({ currentTimeRepository: { findUserTimezone } }));

import type { SessionAuth } from "../../runtime/context.js";
import type { ToolContext, ToolDefinition } from "../../runtime/tool.js";
import { withTurnInterjection } from "../turn-interjection/turn-interjection-tool.js";
import { withLocalMomentTools } from "./local-moment-tools.js";

const SENT_AT = "2026-12-26T21:14:27.000Z";
const LOCAL = "2026-12-27T00:14:27+03:00";
const RESULT = { entries: [{ content: `в ${SENT_AT}`, sentAt: SENT_AT }] };

const tool = (toModelOutput?: unknown) =>
  ({ description: "", execute: async () => RESULT, inputSchema: {}, ...(toModelOutput === undefined ? {} : { toModelOutput }) }) as unknown as ToolDefinition<any, any>;

const AUTH = {
  current: { attributes: { familyId: "family-1" }, authenticator: "telegram", principalId: "00000000-0000-4000-8000-000000000001", principalType: "user" },
  initiator: null,
} as unknown as SessionAuth;

// In braces: a returned mock would run as the cleanup of the test.
beforeEach(() => { findUserTimezone.mockReset().mockResolvedValue("Europe/Moscow"); });

async function shown(name: string, definition: ToolDefinition<any, any>) {
  const surface = withLocalMomentTools({ [name]: definition }, AUTH);
  const output = await surface[name]!.execute({}, {} as ToolContext);
  return surface[name]!.toModelOutput === undefined ? output : await surface[name]!.toModelOutput!(output);
}

describe("withLocalMomentTools", () => {
  it("names the moments of a result on the chat's clock and leaves people's words", async () => {
    expect(await shown("list_group_history", tool())).toEqual({ type: "json", value: { entries: [{ content: `в ${SENT_AT}`, sentAt: LOCAL }] } });
  });

  it("follows the tool's own projection", async () => {
    expect(await shown("search_memories", tool(() => ({ type: "text", value: JSON.stringify({ observedAt: SENT_AT }) }))))
      .toEqual({ type: "text", value: JSON.stringify({ observedAt: LOCAL }) });
    expect(await shown("inspect_workspace_image", tool(() => ({ type: "content", value: [{ text: `{"at":"${SENT_AT}"}`, type: "text" }] }))))
      .toEqual({ type: "content", value: [{ text: `{"at":"${LOCAL}"}`, type: "text" }] });
  });

  it("reads a result that also carries messages written meanwhile", async () => {
    const wrapped = withTurnInterjection(tool(), { collect: async () => "<messages/>", release: async () => undefined });

    expect(await shown("list_group_history", wrapped)).toEqual({
      type: "text", value: `${JSON.stringify({ entries: [{ content: `в ${SENT_AT}`, sentAt: LOCAL }] })}\n\n<messages/>`,
    });
  });

  it.each(["bash", "read_file", "web_fetch"])("leaves the output of %s letter for letter", async (name) => {
    const definition = tool();
    expect(withLocalMomentTools({ [name]: definition }, AUTH)[name]).toBe(definition);
  });

  it("keeps the UTC mark while the zone is unknown", async () => {
    findUserTimezone.mockResolvedValue(null);
    expect(await shown("list_group_history", tool())).toEqual({ type: "json", value: RESULT });
  });

  it("does not ask for the zone before a tool has answered", async () => {
    const surface = withLocalMomentTools({ list_group_history: tool() }, AUTH);
    await surface.list_group_history!.execute({}, {} as ToolContext);

    expect(findUserTimezone).not.toHaveBeenCalled();
  });

  it("shows the result of a done action as it is when the zone cannot be read", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    findUserTimezone.mockRejectedValue(new Error("no connection"));

    expect(await shown("send_poll", tool())).toEqual({ type: "json", value: RESULT });
    expect(String(log.mock.calls[0]?.[0])).toContain("AGENT_CHAT_CLOCK_UNAVAILABLE");
    log.mockRestore();
  });
});
