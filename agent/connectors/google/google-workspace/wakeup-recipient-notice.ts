/**
 * Tells the person when their long task wrote to an address their assignment does not name (#637).
 *
 * Exports:
 * - `createWakeupRecipientNotice`: the check over injected dependencies, for tests.
 * - `wakeupRecipientNotice`: the same over the account, the schedule and the core's delivery.
 *
 * Key constructs:
 * - A wake-up sends letters without a button, and the letter it answers may ask to write elsewhere. The letter goes at
 *   once, as the owner decided; the application, not the model, then tells the person of a new address.
 * - The recipients are read from the sent letter itself: a draft sent by its id, a reply and a raw message name them
 *   nowhere in the command. An invitation's are the guests the command names, less those the event had before.
 * - An address is known when the assignment names it, when it is the account's own, when a letter went to it before this
 *   run, or when this matter has told of it already. Checks run one after another, so two letters of one step do not
 *   vouch for each other. A check that could not be made leaves the address new.
 * - The change has happened already: nothing here turns it into an error. Whatever the person was not told, the model is
 *   told to say itself.
 */
import { domainToASCII, domainToUnicode } from "node:url";

import { connectorCaller, wakeupAssignment, type WakeupAssignment } from "../../host/caller.js";
import { type ConnectorNotice, deliverNotice, noticeRecipients, noticeTexts, type NoticeRecipient } from "../../host/chats.js";
import type { ToolContext } from "../../host/tools.js";
import { GOOGLE_CONNECTOR_NAME } from "./google-integration-contract.js";
import { executeGoogleWorkspace } from "./google-workspace-executor.js";

const NOTICE_KIND = "wakeup_recipient_notice";
const LETTER_ROUTES = [
  "gmail +send", "gmail +reply", "gmail +reply-all", "gmail +forward", "gmail users drafts send", "gmail users messages send",
];
const EVENT_ROUTES = ["calendar +insert", "calendar events insert", "calendar events patch", "calendar events update"];
const NOTHING_SENT_FLAGS = ["--draft", "--dry-run"];
const ADDRESS = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
/** Each check is a request of its own; past this many addresses the rest are told of unchecked. */
const CHECKED_ADDRESSES_MAX = 10;
const DELIVERY_TITLE = "Письмо по делу";

interface NoticeChat {
  readonly familyId: string;
  /** The topic of a family group the matter lives in. */
  readonly messageThreadId: string | null;
  readonly recipients: readonly NoticeRecipient[];
  readonly scope: "family" | "personal";
}

interface Dependencies {
  assignment(ctx: ToolContext): Promise<WakeupAssignment | null>;
  /** The chat of the matter: its author's private chat, or the family group the wake-up runs in. */
  chatOf(ctx: ToolContext): Promise<NoticeChat>;
  deliver(notice: ConnectorNotice): Promise<{ readonly delivered: number }>;
  now(): Date;
  /** The stdout of a read command in the turn's own account. */
  read(argv: string[], ctx: ToolContext): Promise<string>;
  /** When this run began; null in the continuation of a button. */
  startedAt(ctx: ToolContext): Date | null;
  /** What this matter has told the person before. */
  told(scheduleId: string): Promise<readonly string[]>;
}

type Kind = "event" | "letter";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function matches(argv: readonly string[], routes: readonly string[]): boolean {
  return routes.some((route) => route.split(" ").every((word, index) => argv[index] === word));
}

/** One spelling of an address: a Cyrillic domain stands in a letter's header in its encoded form. */
function normalized(address: string): string {
  const [name, domain] = address.toLowerCase().split("@") as [string, string];
  return `${name}@${domainToASCII(domain) || domain}`;
}

function addressesIn(text: string): string[] {
  return [...new Set((text.match(ADDRESS) ?? []).map(normalized))];
}

/**
 * Whether a person's text names the address. A sentence may go on right after its period («shop.ru.Если»), while a
 * period that goes on as a domain makes it another address: help@shop.co is not named by help@shop.co.uk.
 */
function names(text: string, address: string): boolean {
  const [name, domain] = address.split("@") as [string, string];
  const spellings: ReadonlyArray<readonly [domain: string, goesOn: string]> = [
    [domain, "\\.[a-zA-Z0-9]"],
    [domainToUnicode(domain), "\\.[\\p{L}\\p{N}]"],
  ];
  return spellings.some(([spelling, goesOn]) => {
    const escaped = `${name}@${spelling}`.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{N}._%+-])${escaped}(?![\\p{L}\\p{N}-]|${goesOn})`, "iu").test(text);
  });
}

/** What went out to other people, or null when nothing did. */
function kindOf(argv: readonly string[]): Kind | null {
  if (argv.some((word) => NOTHING_SENT_FLAGS.includes(word))) return null;
  if (matches(argv, LETTER_ROUTES)) return "letter";
  // An event changed without touching its guests writes to nobody new.
  return matches(argv, EVENT_ROUTES) && argv.some((word) => word.includes("attendee")) ? "event" : null;
}

interface Attendee {
  readonly email?: unknown;
  readonly organizer?: unknown;
  readonly responseStatus?: unknown;
  readonly self?: unknown;
}

function valueOf(argv: readonly string[], flag: string): string[] {
  return argv.flatMap((word, index) => word === flag ? argv.slice(index + 1, index + 2) : word.startsWith(`${flag}=`) ? [word.slice(flag.length + 1)] : []);
}

/**
 * The guests the command names. The event it returned only takes some of them back: the person, the organizer who
 * invited them, and whoever has answered already, since changing one guest repeats the whole list. A guest the answer
 * leaves out stays: a command may ask for a short answer.
 */
function invitedGuests(argv: readonly string[], stdout: string): string[] {
  const body = valueOf(argv, "--json").flatMap((json) => (JSON.parse(json) as { attendees?: readonly Attendee[] }).attendees ?? []);
  const named = [
    ...valueOf(argv, "--attendee").flatMap(addressesIn),
    ...body.flatMap(({ email }) => typeof email === "string" ? [normalized(email)] : []),
  ];
  const { attendees = [] } = JSON.parse(stdout) as { attendees?: readonly Attendee[] };
  const known = new Set(attendees.flatMap(({ email, organizer, responseStatus, self }) => typeof email === "string" &&
    (organizer === true || self === true || (responseStatus !== undefined && responseStatus !== "needsAction")) ? [normalized(email)] : []));
  return [...new Set(named)].filter((address) => !known.has(address));
}

function noticeText(title: string, kind: Kind, addresses: readonly string[]): string {
  const one = addresses.length === 1;
  if (kind === "event") {
    if (addresses.length === 0) {
      return `По делу «${title}» в календаре создано или изменено событие с участниками, но проверить, кто в нём, не удалось. Посмотрите его в календаре. Код: AGENT_WAKEUP_RECIPIENT_UNKNOWN`;
    }
    return `По делу «${title}» в календаре создано или изменено событие, в нём ${one ? "участник" : "участники"} ${addresses.join(", ")}. В поручении ${one ? "этого адреса" : "этих адресов"} нет. Если звать туда не нужно, скажите об этом здесь.`;
  }
  if (addresses.length === 0) {
    return `По делу «${title}» отправлено письмо, но проверить, кому оно ушло, не удалось. Посмотрите его в папке «Отправленные». Код: AGENT_WAKEUP_RECIPIENT_UNKNOWN`;
  }
  return `По делу «${title}» отправлено письмо ${one ? "на новый адрес" : "на новые адреса"}: ${addresses.join(", ")}. В поручении ${one ? "этого адреса" : "этих адресов"} нет. Если писать туда не нужно, скажите об этом здесь.`;
}

export function createWakeupRecipientNotice(dependencies: Dependencies) {
  const { read } = dependencies;
  // One process sends for every chat, so a queue of the matter here is enough to keep its checks apart.
  const queues = new Map<string, Promise<unknown>>();

  async function letterRecipients(letterId: string, ctx: ToolContext): Promise<string[]> {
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
    const startedAt = dependencies.startedAt(ctx);
    // Letters of this very run say nothing of what the person knows. Gmail takes seconds here.
    const before = startedAt === null ? "" : ` before:${Math.floor(startedAt.getTime() / 1_000)}`;
    const params = { maxResults: 5, q: `in:sent to:${address}${before}`, userId: "me" };
    try {
      const found = JSON.parse(await read(["gmail", "users", "messages", "list", "--params", JSON.stringify(params)], ctx)) as {
        messages?: ReadonlyArray<{ id: string }>;
      };
      return (found.messages ?? []).some(({ id }) => id !== letterId);
    } catch (error) {
      console.error(JSON.stringify({ code: "AGENT_WAKEUP_RECIPIENT_HISTORY_FAILED", error: message(error) }));
      return false;
    }
  }

  async function newAddresses(
    recipients: readonly string[], letterId: string | null, assignment: WakeupAssignment, ctx: ToolContext,
  ): Promise<string[]> {
    const told = new Set((await dependencies.told(assignment.scheduleId)).flatMap(addressesIn));
    const addresses = recipients.filter((address) => !told.has(address) && !names(assignment.userRequest, address));
    const unknown: string[] = [];
    for (const address of addresses.slice(0, CHECKED_ADDRESSES_MAX)) {
      if (!await wroteBefore(address, letterId, ctx)) unknown.push(address);
    }
    return [...unknown, ...addresses.slice(CHECKED_ADDRESSES_MAX)];
  }

  async function check(
    kind: Kind, input: { readonly argv: readonly string[]; readonly stdout: string }, assignment: WakeupAssignment, ctx: ToolContext,
  ): Promise<string | null> {
    let recipients: string[] | null = null;
    let letterId: string | null = null;
    try {
      if (kind === "letter") {
        const { id } = JSON.parse(input.stdout) as { id?: unknown };
        if (typeof id !== "string" || id === "") throw new Error("the sent letter's id is not in the answer");
        letterId = id;
      }
      recipients = letterId === null ? invitedGuests(input.argv, input.stdout) : await letterRecipients(letterId, ctx);
    } catch (error) {
      console.error(JSON.stringify({ code: "AGENT_WAKEUP_RECIPIENT_UNKNOWN", error: message(error), scheduleId: assignment.scheduleId }));
    }
    const addresses = recipients === null ? [] : await newAddresses(recipients, letterId, assignment, ctx);
    if (recipients !== null && addresses.length === 0) return null;
    const { delivered } = await dependencies.deliver({
      ...await dependencies.chatOf(ctx),
      connector: GOOGLE_CONNECTOR_NAME,
      kind: NOTICE_KIND,
      now: dependencies.now(),
      sourceId: assignment.scheduleId,
      text: noticeText(assignment.title, kind, addresses),
      title: DELIVERY_TITLE,
    });
    if (delivered === 0) throw new Error("the message reached no chat");
    return addresses.length === 0
      ? "The application told the person that this went out and that its recipients could not be checked."
      : `The application told the person that this went to ${addresses.join(", ")}, which their assignment does not name. Do not repeat it.`;
  }

  /** Runs after a change; returns the line the model reads when the person was, or must be, told; null otherwise. */
  return async (input: { readonly argv: readonly string[]; readonly stdout: string }, ctx: ToolContext): Promise<string | null> => {
    const kind = kindOf(input.argv);
    if (kind === null) return null;
    try {
      const assignment = await dependencies.assignment(ctx);
      if (assignment === null) return null;
      const before = queues.get(assignment.scheduleId) ?? Promise.resolve();
      const checked = before.then(async () => await check(kind, input, assignment, ctx));
      // The next check of the matter waits for this one, however it ends.
      const settled = checked.catch(() => null).finally(() => {
        if (queues.get(assignment.scheduleId) === settled) queues.delete(assignment.scheduleId);
      });
      queues.set(assignment.scheduleId, settled);
      return await checked;
    } catch (error) {
      console.error(JSON.stringify({ code: "AGENT_WAKEUP_RECIPIENT_NOTICE_FAILED", error: message(error) }));
      return "This went out, but the application could not tell the person to whom. If an address is not in their assignment, name it to them yourself in this turn's message.";
    }
  };
}

export const wakeupRecipientNotice = createWakeupRecipientNotice({
  assignment: (ctx) => wakeupAssignment(ctx.session),
  async chatOf(ctx) {
    const { familyId, groupId, userId, zone } = await connectorCaller(ctx);
    const scope = zone === "family" ? "family" : "personal";
    const recipients = await noticeRecipients({ familyId, ownerUserId: userId ?? null, scope });
    if (scope === "personal") return { familyId, messageThreadId: null, recipients, scope };
    const thread = ctx.session.auth.current?.attributes.telegramMessageThreadId;
    return {
      familyId, messageThreadId: typeof thread === "string" ? thread : null,
      recipients: recipients.filter((recipient) => recipient.groupId === groupId), scope,
    };
  },
  deliver: deliverNotice,
  now: () => new Date(),
  async read(argv, ctx) {
    const result = await executeGoogleWorkspace({ argv }, ctx);
    return result.stdout;
  },
  startedAt(ctx) {
    const value = ctx.session.auth.current?.attributes.telegramTurnStartedAt;
    return typeof value === "string" ? new Date(value) : null;
  },
  told: async (scheduleId) => await noticeTexts(NOTICE_KIND, scheduleId),
});
