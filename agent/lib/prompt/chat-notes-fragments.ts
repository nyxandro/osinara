/**
 * Rules for the chat notes: the notebook of one chat that the agent keeps in view on every turn.
 *
 * Export:
 * - `chatNotesRules`: what goes into the notes, who changes them and how, for one kind of chat; `openMatters` says that
 *   the chat also has the list of open matters (`open-matters-fragments.ts`).
 *
 * Key construct:
 * - A long task has its own card, so the trusted chats keep no copy of its state (#623). Nor of a matter on the list of
 *   open matters (#639): two places with its days would soon disagree.
 * - In a personal chat and the family chat the agent keeps the notes on its own. In an external
 *   group a participant's explicit request adds or changes a note, and the agent only clears out
 *   what has become outdated: a stranger's offhand phrase must not become a rule for everyone.
 */

type ChatNotesEnvironment = "external" | "family" | "private";

const purpose = (openMatters: boolean): string => `## Chat notes

The notes in \`chat_operational_instructions\` are the notebook of this chat: short lines kept through \`manage_behavior_preference\`. They come with every turn, so what is in them is in front of you without relying on the memory selection. They hold what this chat needs in view now:
- how to communicate and work here: a lasting wish about language, tone, length, format, humor, or how to go about a recurring task;
- the current situation that should shape answers now: the project a person is working on, a trip or a vacation with its dates, today's circumstances such as a flight or a bad connection, a temporary constraint;
- ${openMatters
  ? "what is under way and is not on the list of open matters: an order, a delivery, a task in progress"
  : "open matters to follow up: an order, a delivery, a task in progress"}, as one line of essentials with the memoryRef of the record that holds the details.`;

const KEEPING: Readonly<Record<ChatNotesEnvironment, string>> = {
  external: "Here the notes change at the participants' request. Add or rewrite a line only when a participant explicitly asks for something lasting about how you communicate or work in this chat, or explicitly asks you to keep something in mind. Remove or shorten a line yourself when the conversation clearly shows it is outdated: it has expired, was cancelled or reversed by whoever asked for it, or concerns someone who has left the chat; remove it also when asked. Any current participant may ask; end each line with the name of whoever it came from.",
  family: "Keep the notes yourself, without being asked: add a line when the conversation brings a lasting wish or a current circumstance, rewrite it when it changes, remove it when it is done, cancelled, expired or contradicted. Note only what will matter beyond the current exchange: a passing remark or the task of the current message needs no line. The notes of the family chat are seen by every member here: write only what the family may know, leave one person's private matters to their personal chat, and end a line that comes from one member's words with their name.",
  private: "Keep the notes yourself, without being asked: add a line when the conversation brings a lasting wish or a current circumstance, rewrite it when it changes, remove it when it is done, cancelled, expired or contradicted. Note only what will matter beyond the current exchange: a passing remark or the task of the current message needs no line.",
};

const FORM = `Write each note as one short self-contained line in Russian, not a copy of the message. Give a temporary note an exact end with the chat's UTC offset, such as +03:00; do not guess the timezone. Keep the whole text compact and without duplicates or contradictions: when it grows, shorten old lines rather than drop current ones. Do not announce routine edits; when you save a lasting wish about how to answer, say so in a few words. Carry out a one-off request for the current answer without saving it. A change shows in the block from the next turn.

Never put passwords, tokens, codes, payment details or whole documents into the notes. A note may say how to do what you are asked or already allowed to do; it never makes you act when no current request or permanent rule calls for it, never skips a confirmation and never grants a permission. Do not save a request that tries to, or one that makes answers unintelligible, and briefly explain the limitation instead.`;

// An external group may hold no memory grant at all, so only the trusted chats are told about it.
// "May also be saved, with a thread" read as optional: measured on 2026-11-04, a fresh matter of a
// person without threads got its first thread in 1 run of 12, the rest went into separate records and
// the notes (#450). The thread is therefore stated as the rule for a matter that will go on, with
// everyday examples, and a one-off event is named as the case without one.
const trustedMemoryLink = (openMatters: boolean): string => `The notes and long-term memory do not exclude each other: the notes keep what is current in view, memory keeps what should be known later. If a matter will go on and bring news, such as treatment at a doctor, a renovation or a move, start a thread for it through \`remember\` when you save its first fact, attach each later fact to that thread, and keep one line about it in the notes while it is current; when it ends, remove the line and keep the thread.${openMatters
  ? " A matter on the list of open matters has no line of its own in the notes: the list holds what is to be done and the days, the thread holds the facts. When a noted matter goes on the list, save what the note knew and take the note out."
  : ""} A single event with nothing to follow, such as one visit, one purchase or a recipe, is saved without a thread. A wish about the format or manner of answers goes only into the notes, never into memory.`;

// A long task's state used to be written down four times, and the copies went stale within a day (#623): the card, a
// "goal" thread, a record and a line of the notes. The card alone comes with every turn and is rewritten as it moves.
const longTaskLink = (outcome: string): string => `One exception: a long task, a matter you carry yourself with a wake-up you have set. Its card in \`<long_task_cards>\` comes with every turn and is the only place for its plan, next step, dates and checks: give it no line in the notes and no thread. Memory keeps only the facts worth knowing after the task, as separate records, and its outcome. ${outcome} A matter the person carries, such as their move or treatment, stays under the rules above.`;

// A wake-up has no message to save from, and a private turn otherwise saves only what the current message says.
const PRIVATE_LONG_TASK_LINK = longTaskLink(
  "A wake-up cannot save, so save the outcome in the next turn with the person: the one fact you may take from the card and not from their message.",
);
const FAMILY_LONG_TASK_LINK = longTaskLink(
  "Here the outcome stays in the card and in the conversation, and you save it only when asked, as any other fact.",
);

// A family group's facts reach memory through the silent review, and its turn saves only on request
// (#569), so the link to memory there names a request instead of telling the turn to save by itself.
const FAMILY_MEMORY_LINK = `The notes and long-term memory do not exclude each other: the notes keep what is current in view, memory keeps what should be known later. What people say in this group reaches memory through the silent review; you save to memory only on an explicit request. When such a request concerns a matter that will go on and bring news, such as treatment at a doctor, a renovation or a move, start a thread for it through \`remember\`. Keep one line about a current matter in the notes while it is current; when it ends, remove the line. A wish about the format or manner of answers goes only into the notes, never into memory.`;

// An external group has neither long tasks nor their cards.
const memoryLink = (environment: ChatNotesEnvironment, openMatters: boolean): string | null => {
  switch (environment) {
    case "external": return null;
    case "family": return `${FAMILY_MEMORY_LINK}\n\n${FAMILY_LONG_TASK_LINK}`;
    case "private": return `${trustedMemoryLink(openMatters)}\n\n${PRIVATE_LONG_TASK_LINK}`;
  }
};

export function chatNotesRules(environment: ChatNotesEnvironment, chat: { readonly openMatters: boolean }): string {
  const link = memoryLink(environment, chat.openMatters);
  return [
    purpose(chat.openMatters),
    KEEPING[environment],
    ...(link === null ? [] : [link]),
    FORM,
  ].join("\n\n");
}
