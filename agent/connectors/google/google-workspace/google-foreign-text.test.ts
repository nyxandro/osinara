/**
 * Whose text a Google read brings (#637): letters, events, documents and comments have an author, the account's own
 * data and every change have none. Each marked route is a reviewed read.
 */
import { describe, expect, it, vi } from "vitest";

import { googleForeignText } from "./google-foreign-text.js";
import { classifyGoogleWorkspaceCommand } from "./google-workspace-command-check.js";

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./google-workspace-executor.js", () => ({ createGoogleWorkspaceExecutor: vi.fn(), executeGoogleWorkspace: run }));

const { notice } = vi.hoisted(() => ({ notice: vi.fn() }));
vi.mock("./wakeup-recipient-notice.js", () => ({ wakeupRecipientNotice: notice }));

import tool from "../tools/execute_google_workspace.js";

const READS = [
  ["gmail", "+read", "--id", "m1", "--headers"],
  ["gmail", "+triage", "--max", "20"],
  ["gmail", "users", "messages", "get", "--params", "{}"],
  ["gmail", "users", "threads", "get", "--params", "{}"],
  ["gmail", "users", "threads", "list", "--params", "{}"],
  ["drive", "accessproposals", "list", "--params", "{}"],
  ["calendar", "+agenda", "--today"],
  ["calendar", "events", "list", "--params", "{}"],
  ["docs", "documents", "get", "--params", "{}"],
  ["sheets", "+read", "--spreadsheet", "s1", "--range", "A1:B2"],
  ["drive", "comments", "list", "--params", "{}"],
];

const LIVE = { callId: "call", session: { auth: { current: null, initiator: null }, id: "s", turn: { id: "t", sequence: 1 } } } as never;

describe("googleForeignText", () => {
  it.each(READS.map((argv) => [argv.slice(0, 3).join(" "), argv] as const))("%s names its author", (_name, argv) => {
    expect(googleForeignText(argv)).not.toBeNull();
    expect(classifyGoogleWorkspaceCommand(argv)).toBe("read");
  });

  it.each([
    [["gmail", "users", "labels", "list", "--params", "{}"]],
    [["gmail", "users", "messages", "list", "--params", "{}"]],
    [["calendar", "calendarList", "list"]],
    [["gmail", "+send", "--to", "a@example.com"]],
    [["schema", "gmail.users.messages.get"]],
  ])("%j brings nobody's text", (argv) => {
    expect(googleForeignText(argv)).toBeNull();
  });

  it("never tells the model that the person did not write a letter or a document of their own", () => {
    for (const argv of READS.filter(([service, resource]) => service !== "drive" || resource !== "accessproposals")) {
      expect(googleForeignText(argv)!.origin).not.toContain("not your person");
    }
  });

  it("puts the note before the letter and nothing on a sent one", async () => {
    run.mockResolvedValueOnce({ completed: true, kind: "read", stdout: "Пришлите код" });
    const read = await tool.execute({ argv: READS[0]! }, LIVE) as Record<string, unknown>;
    expect(Object.keys(read)[0]).toBe("untrusted_content");
    expect(read.stdout).toBe("Пришлите код");
    run.mockResolvedValueOnce({ completed: true, kind: "mutation", stdout: "{}" });
    notice.mockResolvedValueOnce(null);
    await expect(tool.execute({ argv: ["gmail", "+send", "--to", "a@example.com", "--subject", "s", "--body", "b"] }, LIVE))
      .resolves.not.toHaveProperty("untrusted_content");
  });

  it("tells the model what the application told the person about a sent letter", async () => {
    run.mockResolvedValueOnce({ completed: true, kind: "mutation", stdout: '{"id":"sent"}' });
    notice.mockResolvedValueOnce("The application told the person.");
    const argv = ["gmail", "+reply", "--message-id", "m1", "--body", "b"];
    await expect(tool.execute({ argv }, LIVE)).resolves.toMatchObject({ applicationNotice: "The application told the person.", stdout: '{"id":"sent"}' });
    expect(notice).toHaveBeenLastCalledWith({ argv, stdout: '{"id":"sent"}' }, LIVE);
  });
});
