/**
 * The person hears of a wake-up's letter to an address they never named (#637).
 *
 * Constructs covered:
 * - The recipients come from the sent letter: a reply, a draft sent by its id and a raw message name none themselves.
 * - An address of the assignment, the account's own and one written to before are known; the letter just sent does not
 *   make its own address known.
 * - A draft, a dry run, a read and an event whose guests were not touched tell nobody anything.
 * - A failed check is told as such and logged; nothing of it reaches the sent letter's own result.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectorNotice } from "../../host/chats.js";
import { createWakeupRecipientNotice } from "./wakeup-recipient-notice.js";

const RECIPIENT = { addresseeTelegramUserId: "42", chatId: "42", chatType: "private" as const, groupId: null, ownerUserId: "user" };
const SENT = JSON.stringify({ id: "sent-1", labelIds: ["SENT"], threadId: "thread" });
const ctx = {} as never;

function setup(options: { assignment?: string | null; headers?: Record<string, string>; sentTo?: Record<string, string[]> } = {}) {
  const deliver = vi.fn(async (_notice: ConnectorNotice) => undefined);
  const read = vi.fn(async (argv: string[]) => {
    const params = JSON.parse(argv.at(-1)!) as { id?: string; q?: string };
    if (argv[3] === "get") {
      const headers = options.headers ?? { From: "Я <me@example.com>", To: "Отдел возврата <refund@shop.example>" };
      return JSON.stringify({ id: params.id, payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) } });
    }
    const ids = options.sentTo?.[params.q!.replace("in:sent to:", "")];
    return JSON.stringify(ids === undefined ? { resultSizeEstimate: 0 } : { messages: ids.map((id) => ({ id })) });
  });
  const notice = createWakeupRecipientNotice({
    assignment: async () => options.assignment === null ? null : {
      scheduleId: "schedule", title: "Возврат за наушники", userRequest: options.assignment ?? "Верни деньги, пиши на support@shop.example",
    },
    chatOf: async () => ({ familyId: "family", recipients: [RECIPIENT], scope: "personal" }),
    deliver,
    now: () => new Date("2026-12-24T10:00:00Z"),
    read,
  });
  return { deliver, notice, read, text: () => deliver.mock.calls[0]?.[0].text };
}

describe("wakeupRecipientNotice", () => {
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { logged = vi.spyOn(console, "error").mockImplementation(() => undefined); });
  afterEach(() => { logged.mockRestore(); });

  it.each([
    ["a letter", ["gmail", "+send", "--to", "refund@shop.example", "--subject", "s", "--body", "b"]],
    ["a reply", ["gmail", "+reply", "--message-id", "m2", "--body", "b"]],
    ["a draft sent by its id", ["gmail", "users", "drafts", "send", "--params", '{"userId":"me"}', "--json", '{"id":"r1"}']],
    ["a raw message", ["gmail", "users", "messages", "send", "--params", '{"userId":"me"}', "--json", '{"raw":"x"}']],
  ])("tells of %s to a new address", async (_name, argv) => {
    // Gmail already lists the letter just sent: it alone does not make the address known.
    const { deliver, notice, text } = setup({ sentTo: { "refund@shop.example": ["sent-1"] } });
    await expect(notice({ argv, stdout: SENT }, ctx)).resolves.toContain("refund@shop.example");
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]![0]).toMatchObject({ kind: "wakeup_recipient_notice", recipients: [RECIPIENT], scope: "personal" });
    expect(text()).toBe("По делу «Возврат за наушники» отправлено письмо на новый адрес: refund@shop.example. В поручении этого адреса нет. Если писать туда не нужно, скажите об этом здесь.");
  });

  it.each([
    ["the assignment names it", { headers: { From: "me@example.com", To: "Support@Shop.example" } }],
    ["an earlier letter went to it", { sentTo: { "refund@shop.example": ["sent-1", "older"] } }],
    ["it is the account's own", { headers: { From: "me@example.com", To: "me@example.com" } }],
  ])("says nothing when %s", async (_name, options) => {
    const { deliver, notice } = setup(options);
    await expect(notice({ argv: ["gmail", "+reply", "--message-id", "m2"], stdout: SENT }, ctx)).resolves.toBeNull();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("names only the new ones among many, copies included", async () => {
    const { notice, text } = setup({
      headers: { Bcc: "hidden@third.example", Cc: "support@shop.example", From: "me@example.com", To: "refund@shop.example, old@shop.example" },
      sentTo: { "old@shop.example": ["older"] },
    });
    await notice({ argv: ["gmail", "+reply-all", "--message-id", "m2"], stdout: SENT }, ctx);
    expect(text()).toContain("на новые адреса: hidden@third.example, refund@shop.example. В поручении этих адресов нет.");
  });

  it.each([
    ["a draft", ["gmail", "+send", "--to", "refund@shop.example", "--draft"], '{"id":"d1","message":{"id":"m"}}'],
    ["a dry run", ["gmail", "+reply", "--message-id", "m2", "--dry-run"], "{}"],
    ["a label change", ["gmail", "users", "labels", "create"], "{}"],
    ["an event moved without its guests", ["calendar", "events", "patch", "--json", '{"summary":"x"}'], '{"attendees":[{"email":"a@b.example"}]}'],
  ])("says nothing of %s", async (_name, argv, stdout) => {
    const { deliver, notice, read } = setup();
    await expect(notice({ argv, stdout }, ctx)).resolves.toBeNull();
    expect(deliver).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("tells of an invitation to a new address", async () => {
    const { notice, text } = setup();
    await notice({
      argv: ["calendar", "+insert", "--summary", "Встреча", "--attendee", "plan@third.example"],
      stdout: '{"attendees":[{"email":"me@example.com","self":true},{"email":"plan@third.example"}]}',
    }, ctx);
    expect(text()).toContain("отправлено приглашение в календаре на новый адрес: plan@third.example");
  });

  it("does nothing in a turn that is no wake-up", async () => {
    const { deliver, notice, read } = setup({ assignment: null });
    await expect(notice({ argv: ["gmail", "+reply", "--message-id", "m2"], stdout: SENT }, ctx)).resolves.toBeNull();
    expect(deliver).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("tells that the recipients could not be checked, and keeps the reason in the log", async () => {
    const { notice, read, text } = setup();
    read.mockRejectedValueOnce(new Error("quota"));
    await expect(notice({ argv: ["gmail", "+reply", "--message-id", "m2"], stdout: SENT }, ctx)).resolves.toContain("could not be checked");
    expect(text()).toContain("проверить, кому оно ушло, не удалось");
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("quota"));
  });

  it("never fails the sent letter when the message itself cannot go out", async () => {
    const { deliver, notice } = setup();
    deliver.mockRejectedValueOnce(new Error("telegram down"));
    await expect(notice({ argv: ["gmail", "+reply", "--message-id", "m2"], stdout: SENT }, ctx)).resolves.toBeNull();
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("AGENT_WAKEUP_RECIPIENT_NOTICE_FAILED"));
  });
});
