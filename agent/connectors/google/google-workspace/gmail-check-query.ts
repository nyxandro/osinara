/**
 * Which Gmail search can be watched by a schedule's mail check (#638).
 *
 * Exports:
 * - `gmailCheckQueryRefusal`: the error the model corrects a search from, or null for one that can be watched.
 *
 * Key constructs:
 * - Gmail answers a wrong search with an empty list and no error, so a bad watch looks exactly like silence. What would
 *   make it silent is refused before the watch is set: dates, brackets that swallow the server's own time bound, and
 *   letters the check never reports.
 * - Time belongs to the server. `newer_than:1d` loses the letters of a two-day outage, `before:` ends the watch for good.
 * - The check never looks into spam and trash: the agent looks there itself on the schedule's own day.
 * - `is:unread` loses a letter the person opened on the phone between two looks.
 * - Quoted text is never read as an operator.
 */
import { ModelFacingError } from "../../host/tools.js";

const QUOTED = /"[^"]*"/gu;
const OPERATOR = (names: string) => new RegExp(`(?<![\\p{L}\\p{N}_])-?(?:${names})`, "giu");
const TIME = OPERATOR("(?:after|before|newer|older|newer_than|older_than):\\s*[^\\s(){}]*");
// A label of several words is written with hyphens: `label:read-later` is not the read state.
const READ_STATE = OPERATOR("(?:is|label):(?:unread|read)(?![\\p{L}\\p{N}_-])");
/** These two only where the search asks for such letters: `-from:me` and `-in:spam` are sensible. */
const OWN_LETTERS = /(?<![\p{L}\p{N}_-])(?:in:(?:sent|drafts?)|is:(?:sent|draft)|from:me)(?![\p{L}\p{N}_@.-])/giu;
const NEVER_LOOKED = /(?<![\p{L}\p{N}_-])(?:(?:in|label):(?:spam|trash)|in:anywhere)(?![\p{L}\p{N}_-])/giu;
/** A letter to oneself is received as well as sent, and the check does report it. */
const TO_ONESELF = /(?<![\p{L}\p{N}_-])to:me(?![\p{L}\p{N}_@.-])/iu;

const CLOSING = new Map([["(", ")"], ["{", "}"]]);

function bracketsMatch(text: string): boolean {
  const open: string[] = [];
  for (const character of text) {
    const closing = CLOSING.get(character);
    if (closing !== undefined) open.push(closing);
    else if ((character === ")" || character === "}") && open.pop() !== character) return false;
  }
  return open.length === 0;
}

function found(text: string, pattern: RegExp): string {
  return [...new Set([...text.matchAll(pattern)].map((match) => match[0].trim()))].join(", ");
}

export function gmailCheckQueryRefusal(query: string): ModelFacingError | null {
  const text = query.replaceAll(QUOTED, "\"\"");
  const problems: string[] = [];
  if ((query.match(/"/gu)?.length ?? 0) % 2 !== 0) problems.push("Закройте кавычку.");
  if (!bracketsMatch(text)) problems.push("Закройте скобки: каждой открывающей ( или { нужна своя закрывающая.");
  const time = found(text, TIME);
  if (time !== "") problems.push(`Уберите ${time}: сервер сам смотрит только новые письма, срок в запросе заставит его что-то пропустить.`);
  const readState = found(text, READ_STATE);
  if (readState !== "") problems.push(`Уберите ${readState}: письмо, которое человек успел открыть на телефоне, иначе не найдётся.`);
  const nowhere = found(text, NEVER_LOOKED);
  if (nowhere !== "") problems.push(`Уберите ${nowhere}: в спам и корзину сервер не смотрит, туда вы заглядываете сами в собственный день расписания.`);
  const own = TO_ONESELF.test(text) ? "" : found(text, OWN_LETTERS);
  if (own !== "") problems.push(`Уберите ${own}: проверка сообщает о пришедших письмах, а не об отправленных и черновиках.`);
  if (problems.length === 0) return null;
  return new ModelFacingError({
    category: "input",
    code: "AGENT_GMAIL_CHECK_QUERY_INVALID",
    correction: `${problems.join(" ")} Остальное не меняйте и повторите вызов.`,
    field: "check.mail",
    reason: "По такому запросу следить за почтой нельзя: он молчал бы и тогда, когда письмо пришло",
    retryable: true,
    sideEffectStatus: "not_started",
  });
}
