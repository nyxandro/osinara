/**
 * Tells the person when their long task wrote to an address they never named (#637).
 *
 * Exports:
 * - `createWakeupRecipientNotice`: the check over injected dependencies, for tests.
 * - `wakeupRecipientNotice`: the same over the account, the schedule and the core's delivery.
 *
 * Key constructs:
 * - A wake-up sends letters without a button, and the letter it answers may ask to write elsewhere. The letter goes at
 *   once, as the owner decided; the application, not the model, then tells the person of a new address.
 * - The recipients are read from the sent letter itself: a draft sent by its id, a reply and a raw message name them
 *   nowhere in the command. An invitation names them in the event it returns.
 * - An address is known when the assignment names it, when it is the account's own, or when an earlier letter went to
 *   it. So one address is told of once.
 * - The change has happened already: a failed check never turns it into an error. The person is then told that the
 *   recipients could not be checked, and the log keeps the reason.
 */
import { randomUUID } from "node:crypto";

import { connectorCaller, wakeupAssignment, type WakeupAssignment } from "../../host/caller.js";
import { type ConnectorNotice, deliverNotice, type NoticeRecipient, noticeRecipients } from "../../host/chats.js";
import type { ToolContext } from "../../host/tools.js";
import { GOOGLE_CONNECTOR_NAME } from "./google-integration-contract.js";
import { executeGoogleWorkspace } from "./google-workspace-executor.js";

const LETTER_ROUTES = [
  "gmail +send", "gmail +reply", "gmail +reply-all", "gmail +forward", "gmail users drafts send", "gmail users messages send",
];
const EVENT_ROUTES = ["calendar +insert", "calendar events insert", "calendar events patch", "calendar events update"];
const NOTHING_SENT_FLAGS = ["--draft", "--dry-run"];
const ADDRESS = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
/** Each check is a request of its own; past this many addresses the rest are told of unchecked. */
const CHECKED_ADDRESSES_MAX = 10;
const DELIVERY_TITLE = "Письмо по делу";

interface Dependencies {
  assignment(ctx: ToolContext): Promise<WakeupAssignment | null>;
  /** The chat of the matter: its author's private chat, or the family group the wake-up runs in. */
  chatOf(ctx: ToolContext): Promise<{ familyId: string; recipients: readonly NoticeRecipient[]; scope: "family" | "personal" }>;
  deliver(notice: ConnectorNotice): Promise<unknown>;
  now(): Date;
  /** The stdout of a read command in the turn's own account. */
  read(argv: string[], ctx: ToolContext): Promise<string>;
}

type Change = { readonly kind: "event"; readonly addresses: readonly string[] } | { readonly kind: "letter"; readonly id: string };

function matches(argv: readonly string[], routes: readonly string[]): boolean {
  return routes.some((route) => route.split(" ").every((word, index) => argv[index] === word));
}

function addressesIn(text: string): string[] {
  return [...new Set((text.match(ADDRESS) ?? []).map((address) => address.toLowerCase()))];
}

/** What went out to other people, or null when nothing did. */
function sentChange(argv: readonly string[], stdout: string): Change | null {
  if (argv.some((word) => NOTHING_SENT_FLAGS.includes(word))) return null;
  if (matches(argv, LETTER_ROUTES)) {
    const { id } = JSON.parse(stdout) as { id?: unknown };
    if (typeof id !== "string" || id === "") throw new Error("the sent letter's id is not in the answer");
    return { id, kind: "letter" };
  }
  // An event changed without touching its guests writes to nobody new.
  if (!argv.some((word) => word.includes("attendee"))) return null;
  const { attendees } = JSON.parse(stdout) as { attendees?: ReadonlyArray<{ email?: unknown; self?: unknown }> };
  const addresses = (attendees ?? []).flatMap(({ email, self }) => typeof email === "string" && self !== true ? [email.toLowerCase()] : []);
  return addresses.length === 0 ? null : { addresses, kind: "event" };
}

function noticeText(assignment: WakeupAssignment, change: Change["kind"], addresses: readonly string[]): string {
  const what = change === "letter" ? "отправлено письмо" : "отправлено приглашение в календаре";
  if (addresses.length === 0) {
    return `По делу «${assignment.title}» ${what}, но проверить, кому оно ушло, не удалось. Посмотрите его в папке «Отправленные». Код: AGENT_WAKEUP_RECIPIENT_UNKNOWN`;
  }
  const where = addresses.length === 1 ? "на новый адрес" : "на новые адреса";
  const missing = addresses.length === 1 ? "этого адреса" : "этих адресов";
  return `По делу «${assignment.title}» ${what} ${where}: ${addresses.join(", ")}. В поручении ${missing} нет. Если писать туда не нужно, скажите об этом здесь.`;
}

export function createWakeupRecipientNotice(dependencies: Dependencies) {
  const { read } = dependencies;

  async function recipientsOf(letterId: string, ctx: ToolContext): Promise<string[]> {
    const params = { format: "metadata", id: letterId, metadataHeaders: ["From", "To", "Cc", "Bcc"], userId: "me" };
    const letter = JSON.parse(await read(["gmail", "users", "messages", "get", "--params", JSON.stringify(params)], ctx)) as {
      payload?: { headers?: ReadonlyArray<{ name: string; value: string }> };
    };
    const headers = letter.payload?.headers ?? [];
    const own = new Set(headers.filter(({ name }) => name.toLowerCase() === "from").flatMap(({ value }) => addressesIn(value)));
    const to = headers.filter(({ name }) => name.toLowerCase() !== "from").flatMap(({ value }) => addressesIn(value));
    if (to.length === 0) throw new Error("the sent letter names no recipient");
    return [...new Set(to)].filter((address) => !own.has(address));
  }

  async function wroteBefore(address: string, letterId: string | null, ctx: ToolContext): Promise<boolean> {
    const params = { maxResults: 5, q: `in:sent to:${address}`, userId: "me" };
    const found = JSON.parse(await read(["gmail", "users", "messages", "list", "--params", JSON.stringify(params)], ctx)) as {
      messages?: ReadonlyArray<{ id: string }>;
    };
    return (found.messages ?? []).some(({ id }) => id !== letterId);
  }

  async function newAddresses(change: Change, assignment: WakeupAssignment, ctx: ToolContext): Promise<string[]> {
    const named = new Set(addressesIn(assignment.userRequest));
    const addresses = (change.kind === "event" ? change.addresses : await recipientsOf(change.id, ctx)).filter((address) => !named.has(address));
    const unknown: string[] = [];
    for (const address of addresses.slice(0, CHECKED_ADDRESSES_MAX)) {
      if (!await wroteBefore(address, change.kind === "letter" ? change.id : null, ctx)) unknown.push(address);
    }
    return [...unknown, ...addresses.slice(CHECKED_ADDRESSES_MAX)];
  }

  /** Runs after a change; returns the line the model reads when the person was told, or null. */
  return async (input: { readonly argv: readonly string[]; readonly stdout: string }, ctx: ToolContext): Promise<string | null> => {
    if (!matches(input.argv, [...LETTER_ROUTES, ...EVENT_ROUTES])) return null;
    try {
      const assignment = await dependencies.assignment(ctx);
      if (assignment === null) return null;
      let kind: Change["kind"] = matches(input.argv, LETTER_ROUTES) ? "letter" : "event";
      let addresses: string[] = [];
      try {
        const change = sentChange(input.argv, input.stdout);
        if (change === null) return null;
        kind = change.kind;
        addresses = await newAddresses(change, assignment, ctx);
        if (addresses.length === 0) return null;
      } catch (error) {
        console.error(JSON.stringify({ code: "AGENT_WAKEUP_RECIPIENT_UNKNOWN", error: error instanceof Error ? error.message : String(error), scheduleId: assignment.scheduleId }));
      }
      const chat = await dependencies.chatOf(ctx);
      await dependencies.deliver({
        ...chat,
        connector: GOOGLE_CONNECTOR_NAME,
        kind: "wakeup_recipient_notice",
        now: dependencies.now(),
        sourceId: randomUUID(),
        text: noticeText(assignment, kind, addresses),
        title: DELIVERY_TITLE,
      });
      return addresses.length === 0
        ? "The application told the person that this went out and that its recipients could not be checked."
        : `The application told the person that this went to an address their assignment does not name: ${addresses.join(", ")}. Do not repeat it.`;
    } catch (error) {
      console.error(JSON.stringify({ code: "AGENT_WAKEUP_RECIPIENT_NOTICE_FAILED", error: error instanceof Error ? error.message : String(error) }));
      return null;
    }
  };
}

export const wakeupRecipientNotice = createWakeupRecipientNotice({
  assignment: (ctx) => wakeupAssignment(ctx.session),
  async chatOf(ctx) {
    const { familyId, groupId, userId, zone } = await connectorCaller(ctx);
    const scope = zone === "family" ? "family" : "personal";
    const recipients = await noticeRecipients({ familyId, ownerUserId: userId ?? null, scope });
    return { familyId, recipients: scope === "family" ? recipients.filter((recipient) => recipient.groupId === groupId) : recipients, scope };
  },
  deliver: deliverNotice,
  now: () => new Date(),
  async read(argv, ctx) {
    const result = await executeGoogleWorkspace({ argv }, ctx);
    return result.stdout;
  },
});
