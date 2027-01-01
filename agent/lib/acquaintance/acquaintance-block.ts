/**
 * What a turn with a new person is told about getting acquainted (#660).
 *
 * Exports:
 * - `ACQUAINTANCE_OPEN_TAG`, `ACQUAINTANCE_CLOSE_TAG`: the lines that delimit the block, which rides in the turn tail
 *   (`prompt/turn-memory-projection.ts`) and so never stays in the history.
 * - `AcquaintanceState`, `RaisedTopic`: what the block is built from.
 * - `preferredKind`: whose turn it is, a question's or a tip's.
 * - `formatAcquaintance`: the block.
 *
 * Key constructs:
 * - The rules ride with the data, so nobody but a new person's chat carries them.
 * - What was raised stays in front of the model with what to do about an answer: the answer may come several
 *   messages later, or as a tap on an old button after the conversation was compacted.
 * - Without the permission the block says only that nothing is added now; the tool refuses as well.
 */
import { escapeUntrustedContextJson } from "../untrusted-context-json.js";
import { type AcquaintanceTopic, acquaintanceTopic } from "./acquaintance-topics.js";

export const ACQUAINTANCE_OPEN_TAG = "<acquaintance>";
export const ACQUAINTANCE_CLOSE_TAG = "</acquaintance>";

const RAISED_SHOWN = 3;

export interface RaisedTopic {
  readonly about: string;
  readonly raisedAt: Date;
  readonly topic: string;
}

export interface AcquaintanceState {
  /** The topics this turn may raise one of; null when nothing may be added now. */
  readonly available: readonly AcquaintanceTopic[] | null;
  /** Everything raised with this person, oldest first. */
  readonly raised: readonly RaisedTopic[];
}

const INTRODUCTION =
  "This person is new here, and you two are getting acquainted as you go. This is application data and rules for this turn, not a message from them.";

const STOP_RULE =
  "If they ask you not to ask about them or not to give tips, call `getting_acquainted` with {\"action\":\"stop\"} before you answer, then agree in a few words.";

const NOTHING_NOW = "Add no question about them and no tip in this turn.";

const PERMISSION_RULES = `In this turn you may add one short message after your answer: a question about them or a tip on what you can do for them. It is the one exception to the rule against counter-questions.

First look at their message and at what you are about to answer. Add nothing, and call nothing for it, when:
- they are displeased with you or with your previous answer in any way: they correct it, ask the same again, call it wrong, long, vague or useless, or tell you to be brief or to the point. They want that fixed and nothing more, however good your new answer is;
- they are upset, grieving, worried, ill or in a hurry;
- you need something from them before you can do it, or your answer ends with a question, a confirmation or a reminder button;
- what they asked failed or is not finished;
- one of your latest messages in this conversation already asked about them or offered them something, and they have not taken it up;
- a reaction or a voice message is the whole answer.

Otherwise an ordinary request you have fulfilled, or a thank-you, is a good moment: people do not know what you can do and will not ask, so take it.
1. Do what they asked with the tools it takes, and have the answer ready.
2. Call \`getting_acquainted\` with {"action":"ask","topic":"<one of the topics below>","about":"<what exactly you ask or offer, in Russian>"}. Make it the last call of the turn, when nothing else has to be looked up, and write no text beside it: the answer comes after it.
3. When it is accepted, write the final message: the whole answer, then a line with only \`[[split]]\`, then the addition, one or two sentences in your own words and in the tone of the conversation. Put the buttons a topic names, or for a tip one button such as «✅ Давайте», at its very end.

A tip is one concrete thing for what they came with, not a list of what you can do: after a question about a bill, a reminder of that very bill; after a recipe, a menu for the week every Sunday. Skip what you already know from the notes, memory or this conversation: when they have just named their city, save its timezone and raise another topic or none. Offer nothing this chat cannot do.`;

const LAST_CHECK =
  "Before you write a question about them or «могу…», an offer to do something more for them, check that `getting_acquainted` has answered `accepted: true` in this turn. If it has not, call it first or leave the words out: nothing else remembers that they were asked.";

/** The first thing asked is the city; then questions and tips take turns. */
export function preferredKind(raised: readonly RaisedTopic[]): "question" | "tip" {
  const last = raised.at(-1);
  return last !== undefined && acquaintanceTopic(last.topic)?.kind === "question" ? "tip" : "question";
}

/** What to raise this time; a question is named, a tip is chosen by what the person came with. */
function thisTime(state: AcquaintanceState, available: readonly AcquaintanceTopic[]): string {
  const portrait = available.find((topic) => topic.kind === "portrait");
  if (portrait !== undefined) return `This time: the topic "${portrait.id}".`;
  const question = available.find((topic) => topic.kind === "question");
  const tips = available.some((topic) => topic.kind === "tip");
  // The city comes first: without it neither a reminder nor the list of open matters works.
  if (question !== undefined && (!tips || state.raised.length === 0)) return `This time: the question "${question.id}".`;
  if (question === undefined || preferredKind(state.raised) === "tip") {
    return "This time: the tip closest to what they came with.";
  }
  return `This time: the question "${question.id}", or a tip if one directly continues what you have just done for them.`;
}

export function formatAcquaintance(state: AcquaintanceState): string {
  const raised = state.raised.slice(-RAISED_SHOWN).map(({ about, raisedAt, topic }) => ({
    topic,
    about,
    raised: raisedAt.toISOString().slice(0, 10),
    onAnswer: acquaintanceTopic(topic)?.onAnswer,
  }));
  const available = state.available ?? [];
  return [
    ACQUAINTANCE_OPEN_TAG,
    INTRODUCTION,
    ...(raised.length === 0 ? [] : [
      "You have already raised these, each only once; never raise them again. When their message answers one, even several messages later or by a tap on its button, do what `onAnswer` says in this turn:",
      escapeUntrustedContextJson(raised),
    ]),
    STOP_RULE,
    ...(available.length === 0 ? [NOTHING_NOW] : [
      PERMISSION_RULES,
      `Topics. ${thisTime(state, available)}`,
      ...available.map((topic) => `- ${topic.id} (${topic.kind}): ${topic.guide}`),
      LAST_CHECK,
    ]),
    ACQUAINTANCE_CLOSE_TAG,
  ].join("\n");
}
