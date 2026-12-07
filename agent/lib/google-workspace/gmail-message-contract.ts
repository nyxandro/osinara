/** Structured contract for Gmail message state changes over one bounded batch of exact messages. */
import { z } from "zod";

import { AppError } from "../../connectors/host/tools.js";

// A larger selection goes through consecutive calls, so one call's ID list stays small.
export const GMAIL_MESSAGE_BATCH_MAX = 30;

function isVisibleIdentifier(value: string): boolean {
  return [...value].every((character) =>
    character.trim() !== "" && !/[\p{Cc}\p{Cf}]/u.test(character)
  );
}

const messageIdSchema = z.string().min(1).max(512).refine(
  isVisibleIdentifier,
  "messageId должен состоять из видимых символов без пробелов",
);

export const gmailMessageInputSchema = z.object({
  action: z.enum(["trash", "delete", "restore", "mark_read", "mark_unread"]).describe(
    "The exact state change, the same for all messages of the batch",
  ),
  messageIds: z.array(messageIdSchema).min(1).max(GMAIL_MESSAGE_BATCH_MAX).refine(
    (ids) => new Set(ids).size === ids.length,
    "messageIds не должны повторяться",
  ).describe(
    `Exact Gmail message IDs from a read or search result, from 1 to ${GMAIL_MESSAGE_BATCH_MAX} per call`,
  ),
  profileRef: z.string().min(1).max(512).refine(
    isVisibleIdentifier,
    "profileRef должен состоять из видимых символов без пробелов",
  ).describe("The exact reference to the Google profile from the Gmail read result"),
}).strict();

export type GmailMessageInput = z.infer<typeof gmailMessageInputSchema>;
type GmailMessageAction = GmailMessageInput["action"];

const LABEL_CHANGES: Readonly<Record<
  Exclude<GmailMessageAction, "delete">,
  { addLabelIds?: string[]; removeLabelIds?: string[] }
>> = {
  // Gmail documents TRASH and UNREAD as manually applicable system labels, so one batchModify
  // request changes the whole batch instead of one provider call per message.
  mark_read: { removeLabelIds: ["UNREAD"] },
  mark_unread: { addLabelIds: ["UNREAD"] },
  restore: { removeLabelIds: ["TRASH"] },
  trash: { addLabelIds: ["TRASH"] },
};

export function gmailMessageMutationArgv(
  input: Pick<GmailMessageInput, "action" | "messageIds">,
): string[] {
  const route = ["gmail", "users", "messages", input.action === "delete" ? "batchDelete" : "batchModify"];
  const body = input.action === "delete"
    ? { ids: input.messageIds }
    : { ids: input.messageIds, ...LABEL_CHANGES[input.action] };
  return [...route, "--params", JSON.stringify({ userId: "me" }), "--json", JSON.stringify(body)];
}

export function requireGmailMessageInput(input: unknown): GmailMessageInput {
  const parsed = gmailMessageInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(
      "AGENT_GMAIL_MESSAGE_INPUT_INVALID",
      `Не удалось определить письма, профиль или действие Gmail. Передайте от 1 до ${GMAIL_MESSAGE_BATCH_MAX} разных messageId и точный profileRef`,
    );
  }
  return parsed.data;
}
