/**
 * The person hears of a wake-up's letter to an address their assignment does not name (#637).
 *
 * Constructs covered:
 * - The recipients come from the sent letter: a reply, a draft sent by its id and a raw message name none themselves.
 * - An address of the assignment in any spelling, the account's own, one written to before this run and one this matter
 *   told of already are known. Two letters of one step do not vouch for each other and are told of once.
 * - An event tells of the guests the command names, never of the person, the organizer or guests it did not touch.
 * - A draft, a dry run and an event whose guests were not touched tell nobody anything.
 * - A failed history check leaves the address new; unread recipients are told as such; a message that reached no chat
 *   is handed to the model, and the sent letter's own result never fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectorNotice } from "../../host/chats.js";
import { createWakeupRecipientNotice } from "./wakeup-recipient-notice.js";

const RECIPIENT = { addresseeTelegramUserId: "42", chatId: "42", chatType: "private" as const, groupId: null, ownerUserId: "user" };
const STARTED_AT = new Date("2026-12-24T09:00:00Z");
const REPLY = ["gmail", "+reply", "--message-id", "m2", "--body", "b"];
const ctx = {} as never;
/** A turn with the person, in which nothing is checked. */
const LIVE = { live: true } as never;
const sent = (id = "sent-1") => JSON.stringify({ id, labelIds: ["SENT"], threadId: "thread" });

interface Options {
  assignment?: string | null;
  headers?: Record<string, string>;
  /** Letters to an address with the time each was sent. */
  sentTo?: Record<string, Record<string, Date>>;
  startedAt?: Date | null;
}

function setup(options: Options = {}) {
  const told: string[] = [];
  const deliver = vi.fn(async (notice: ConnectorNotice) => {
    // As the core does: only a delivered message is recorded.
    if (notice.recipients.length > 0) told.push(notice.text);
    return { delivered: notice.recipients.length, failed: 0 };
  });
  const read = vi.fn(async (argv: string[]) => {
    const params = JSON.parse(argv.at(-1)!) as { id?: string; q?: string };
    if (argv[3] === "get") {
      const headers = options.headers ?? { From: "Я <me@example.com>", To: "Отдел возврата <refund@shop.example>" };
      return JSON.stringify({ id: params.id, payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) } });
    }
    const [, address, , before] = /^in:sent to:(\S+)( before:(\d+))?$/u.exec(params.q!)!;
    const letters = Object.entries(options.sentTo?.[address!] ?? {})
      .filter(([, at]) => before === undefined || at.getTime() < Number(before) * 1_000);
    return JSON.stringify(letters.length === 0 ? { resultSizeEstimate: 0 } : { messages: letters.map(([id]) => ({ id })) });
  });
  const chat = vi.fn(async () => ({ familyId: "family", messageThreadId: null as string | null, recipients: [RECIPIENT], scope: "personal" as const }));
  const notice = createWakeupRecipientNotice({
    assignment: async (turn) => options.assignment === null || turn === LIVE ? null : {
      scheduleId: "schedule", title: "Возврат за наушники", userRequest: options.assignment ?? "Верни деньги, пиши на support@shop.example",
    },
    chatOf: chat,
    deliver,
    now: () => new Date("2026-12-24T10:00:00Z"),
    read,
    startedAt: () => options.startedAt === undefined ? STARTED_AT : options.startedAt,
    told: async () => [...told],
  });
  return { chat, deliver, notice, read, texts: () => deliver.mock.calls.map(([{ text }]) => text) };
}

describe("wakeupRecipientNotice", () => {
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { logged = vi.spyOn(console, "error").mockImplementation(() => undefined); });
  afterEach(() => { logged.mockRestore(); });

  it.each([
    ["a letter", ["gmail", "+send", "--to", "refund@shop.example", "--subject", "s", "--body", "b"]],
    ["a reply", REPLY],
    ["a draft sent by its id", ["gmail", "users", "drafts", "send", "--params", '{"userId":"me"}', "--json", '{"id":"r1"}']],
    ["a raw message", ["gmail", "users", "messages", "send", "--params", '{"userId":"me"}', "--json", '{"raw":"x"}']],
  ])("tells of %s to a new address", async (_name, argv) => {
    const { deliver, notice, texts } = setup();
    await expect(notice({ argv, stdout: sent() }, ctx)).resolves.toContain("The application told the person that this went to refund@shop.example");
    expect(deliver.mock.calls[0]![0]).toMatchObject({ kind: "wakeup_recipient_notice", recipients: [RECIPIENT], scope: "personal", sourceId: "schedule" });
    expect(texts()).toEqual(["По делу «Возврат за наушники» отправлено письмо на новый адрес: refund@shop.example. В поручении этого адреса нет. Если писать туда не нужно, скажите об этом здесь."]);
  });

  it.each<[string, Options]>([
    ["the assignment names it", { headers: { From: "me@example.com", To: "Support@Shop.example" } }],
    ["the assignment names it and goes on after its period", {
      assignment: "Пиши на refund@shop.example.Если не ответят — ещё раз",
    }],
    ["the assignment spells its domain in Cyrillic", {
      assignment: "Пиши на почта@пример.рф", headers: { From: "me@example.com", To: "почта@xn--e1afmkfd.xn--p1ai" },
    }],
    ["a letter went to it before this run", { sentTo: { "refund@shop.example": { older: new Date("2026-12-20T09:00:00Z") } } }],
    ["it is the account's own", { headers: { From: "me@example.com", To: "me@example.com" } }],
  ])("says nothing when %s", async (_name, options) => {
    const { deliver, notice } = setup(options);
    await expect(notice({ argv: REPLY, stdout: sent() }, ctx)).resolves.toBeNull();
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each([
    ["help@shop.co.uk", "help@shop.co"], ["help@shop.com.ua", "help@shop.com"], ["почта@пример.рф.ком", "почта@xn--e1afmkfd.xn--p1ai"],
  ])("tells of a look-alike that only begins the address of the assignment: %s", async (named, to) => {
    const { notice, texts } = setup({ assignment: `Пиши на ${named}`, headers: { From: "me@example.com", To: to } });
    await notice({ argv: REPLY, stdout: sent() }, ctx);
    expect(texts()).toHaveLength(1);
  });

  it("does not take a longer address of the assignment for this one", async () => {
    const { notice, texts } = setup({ assignment: "Пиши на xrefund@shop.example или refund@shop.example-help.example" });
    await notice({ argv: REPLY, stdout: sent() }, ctx);
    expect(texts()).toHaveLength(1);
  });

  it("tells once of two letters sent to one new address in the same step", async () => {
    const now = new Date("2026-12-24T09:59:00Z");
    const { notice, texts } = setup({ sentTo: { "refund@shop.example": { "sent-1": now, "sent-2": now } } });
    await Promise.all(["sent-1", "sent-2"].map(async (id) => await notice({ argv: REPLY, stdout: sent(id) }, ctx)));
    expect(texts()).toHaveLength(1);
  });

  it("does not count the letter itself in a button's continuation, which knows no start", async () => {
    const { notice, texts } = setup({ sentTo: { "refund@shop.example": { "sent-1": new Date() } }, startedAt: null });
    await notice({ argv: REPLY, stdout: sent() }, ctx);
    expect(texts()).toHaveLength(1);
  });

  it("names only the new ones among many, copies included", async () => {
    const { notice, texts } = setup({
      headers: { Bcc: "hidden@third.example", Cc: "support@shop.example", From: "me@example.com", To: "refund@shop.example, old@shop.example" },
      sentTo: { "old@shop.example": { older: new Date("2026-12-01T00:00:00Z") } },
    });
    await notice({ argv: ["gmail", "+reply-all", "--message-id", "m2"], stdout: sent() }, ctx);
    expect(texts()[0]).toContain("на новые адреса: hidden@third.example, refund@shop.example. В поручении этих адресов нет.");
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

  it("tells of a guest the command invited, once for the matter, and not of the others in the event", async () => {
    const { notice, texts } = setup();
    const stdout = JSON.stringify({ attendees: [
      { email: "me@example.com", self: true }, { email: "clinic@z.example", organizer: true }, { email: "colleague@z.example" }, { email: "plan@third.example" },
    ] });
    await notice({ argv: ["calendar", "+insert", "--summary", "Встреча", "--attendee", "plan@third.example"], stdout }, ctx);
    await notice({ argv: ["calendar", "events", "patch", "--json", '{"attendees":[{"email":"plan@third.example"}]}'], stdout }, ctx);
    expect(texts()).toEqual(["По делу «Возврат за наушники» в календаре создано или изменено событие, в нём участник plan@third.example. В поручении этого адреса нет. Если звать туда не нужно, скажите об этом здесь."]);
  });

  it("tells of an invited guest the short answer of the command leaves out", async () => {
    const { notice, texts } = setup();
    const argv = ["calendar", "events", "insert", "--params", '{"fields":"id"}', "--json", '{"attendees":[{"email":"plan@third.example"}]}'];
    await notice({ argv, stdout: '{"id":"event"}' }, ctx);
    expect(texts()[0]).toContain("участник plan@third.example");
  });

  it("does not name a guest who had already answered when another is added", async () => {
    const { notice, texts } = setup();
    await notice({
      argv: ["calendar", "events", "patch", "--json", '{"attendees":[{"email":"colleague@z.example"},{"email":"doctor@c.example"}]}'],
      stdout: '{"attendees":[{"email":"colleague@z.example","responseStatus":"accepted"},{"email":"doctor@c.example","responseStatus":"needsAction"}]}',
    }, ctx);
    expect(texts()[0]).toContain("в нём участник doctor@c.example.");
  });

  it("does not hold a letter of another chat while a matter is being checked", async () => {
    const { notice, read } = setup();
    const answers = read.getMockImplementation()!;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    read.mockImplementation(async (argv) => { await held; return await answers(argv); });
    const matter = notice({ argv: REPLY, stdout: sent() }, ctx);
    await expect(notice({ argv: REPLY, stdout: sent("sent-2") }, LIVE)).resolves.toBeNull();
    release();
    await expect(matter).resolves.toContain("The application told");
  });

  it("says nothing when the person's invitation is accepted for them", async () => {
    const { deliver, notice } = setup();
    await expect(notice({
      argv: ["calendar", "events", "patch", "--json", '{"attendees":[{"email":"me@example.com","responseStatus":"accepted"}]}'],
      stdout: '{"attendees":[{"email":"clinic@z.example","organizer":true},{"email":"colleague@z.example"},{"email":"me@example.com","self":true}]}',
    }, ctx)).resolves.toBeNull();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("does nothing in a turn that is no wake-up", async () => {
    const { deliver, notice, read } = setup({ assignment: null });
    await expect(notice({ argv: REPLY, stdout: sent() }, ctx)).resolves.toBeNull();
    expect(deliver).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("names the address when only its history could not be checked", async () => {
    const { notice, read, texts } = setup();
    const answers = read.getMockImplementation()!;
    read.mockImplementation(async (argv) => {
      if (argv[3] === "list") throw new Error("quota");
      return await answers(argv);
    });
    await notice({ argv: REPLY, stdout: sent() }, ctx);
    expect(texts()[0]).toContain("на новый адрес: refund@shop.example");
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("quota"));
  });

  it.each([
    ["a letter", REPLY, "«Отправленные»"],
    ["an event", ["calendar", "events", "insert", "--json", '{"attendees":[{"email":"plan@third.example"}]}'], "Посмотрите его в календаре"],
  ])("tells that the recipients of %s could not be read, and where to look", async (_name, argv, where) => {
    const { notice, texts } = setup();
    await expect(notice({ argv, stdout: "not json" }, ctx)).resolves.toContain("could not be checked");
    expect(texts()[0]).toContain(where);
  });

  it.each<[string, (test: ReturnType<typeof setup>) => void]>([
    ["reached no chat", ({ deliver }) => { deliver.mockResolvedValueOnce({ delivered: 0, failed: 1 }); }],
    ["has no recipient", ({ chat }) => { chat.mockResolvedValueOnce({ familyId: "family", messageThreadId: null, recipients: [], scope: "personal" }); }],
    ["failed", ({ deliver }) => { deliver.mockRejectedValueOnce(new Error("telegram down")); }],
  ])("asks the model to name the address itself when the message %s, and goes on with the next letter", async (_name, breakIt) => {
    const test = setup();
    breakIt(test);
    await expect(test.notice({ argv: REPLY, stdout: sent() }, ctx)).resolves.toContain("name it to them yourself");
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("AGENT_WAKEUP_RECIPIENT_NOTICE_FAILED"));
    test.deliver.mockClear();
    test.deliver.mockResolvedValueOnce({ delivered: 1, failed: 0 });
    await expect(test.notice({ argv: REPLY, stdout: sent("sent-2") }, ctx)).resolves.toContain("The application told");
  });

  it("speaks in the topic the matter lives in", async () => {
    const { chat, deliver, notice } = setup();
    chat.mockResolvedValueOnce({ familyId: "family", messageThreadId: "7", recipients: [RECIPIENT], scope: "personal" });
    await notice({ argv: REPLY, stdout: sent() }, ctx);
    expect(deliver.mock.calls[0]![0].messageThreadId).toBe("7");
  });
});
