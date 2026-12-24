/**
 * A clock time glued to the date of a Gmail search (#633).
 *
 * Exports:
 * - `gmailSearchDateRefusal`: the error the model corrects such a search from, or null for any other command.
 *
 * Key constructs:
 * - Gmail takes a day or Unix seconds after `after:`, `before:`, `newer:` and `older:`. On `after:2026/12/21/1835` it
 *   answers with an empty list and no error, so the agent takes a wrong search for an empty mailbox: on 2026-12-21 it
 *   told the person there was no answer while the letter lay there.
 * - A rule in a skill did not hold (v0.88.0): the agent repeats its own earlier search from the history. On the stand it
 *   was left without a single right search in 8 runs of 16, and in none of 84 once the search was refused.
 * - The replacement is named exactly, a whole day wider: nobody knows which time zone the clock time was meant in, and a
 *   known letter seen again costs less than a missed one. It is not carried out silently: the agent asked for something
 *   else and would go on asking for it.
 * - Only a full date with a time glued to it is refused. A time after a space is also a legitimate search for that text,
 *   and quoted text is never read as an operator.
 * - The check is for the model alone: it guards no right, so the runner's own allowlist does not repeat it.
 */
import { ModelFacingError } from "../../host/tools.js";

/** The routes that take a Gmail search, and the flag that carries it. */
const SEARCH_FLAGS: ReadonlyArray<readonly [route: readonly string[], flag: "--params" | "--query"]> = [
  [["gmail", "+triage"], "--query"],
  [["gmail", "users", "drafts", "list"], "--params"],
  [["gmail", "users", "messages", "list"], "--params"],
  [["gmail", "users", "threads", "list"], "--params"],
];

// Quoted text goes first, so that a bound inside it is consumed with it. A date is YYYY/MM/DD or MM/DD/YYYY, the two
// forms of Gmail's help. The time ends where another condition may begin; a second date is a range, not a time.
const QUOTED_OR_BRACKET = '"[^"]*"|(-?[({]|[)}])';
const BOUND = "(?<![\\p{L}\\p{N}_])(-?)(after|before|newer|older):\\s*";
const DATE = "(?:(\\d{4})([/-])(\\d{1,2})\\5(\\d{1,2})|(\\d{1,2})([/-])(\\d{1,2})\\9(\\d{4}))";
const GLUED_TIME = "[/T:_,.+-]+(?!\\d{4}[/-]\\d)\\d[\\d:.]*\\p{L}*(?:[+-]\\d[\\d:]*)?";
const SEARCH_PARTS = new RegExp(`${QUOTED_OR_BRACKET}|${BOUND}${DATE}${GLUED_TIME}`, "giu");

function queryOfParams(params: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(params);
  } catch {
    // gws refuses broken JSON itself and names the place.
    return [];
  }
  const query = (parsed as { q?: unknown } | null)?.q;
  return typeof query === "string" ? [query] : [];
}

function searchQueries(argv: readonly string[]): string[] {
  const search = SEARCH_FLAGS.find(([route]) => route.every((segment, index) => argv[index] === segment));
  if (search === undefined) return [];
  const flag = search[1];
  const values = argv.flatMap((argument, index) => {
    if (argument === flag) return argv.slice(index + 1, index + 2);
    return argument.startsWith(`${flag}=`) ? [argument.slice(flag.length + 1)] : [];
  });
  return flag === "--query" ? values : values.flatMap(queryOfParams);
}

/** The day `shift` days from the given one, as Gmail writes it; null when there is no such day. */
function shiftedDay(year: number, month: number, day: number, shift: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  date.setUTCDate(day + shift);
  return date.toISOString().slice(0, 10).replaceAll("-", "/");
}

export function gmailSearchDateRefusal(argv: readonly string[]): ModelFacingError | null {
  const replacements = new Set<string>();
  const impossible = new Set<string>();
  for (const query of searchQueries(argv)) {
    // Whether the search is inside an excluded group, such as `-(after:… from:…)`, for every open bracket.
    const excluded: boolean[] = [];
    for (const match of query.matchAll(SEARCH_PARTS)) {
      const [written, bracket, minus, operator] = match;
      if (bracket !== undefined) {
        if (/[)}]/u.test(bracket)) excluded.pop();
        else excluded.push((excluded.at(-1) ?? false) !== bracket.startsWith("-"));
      }
      if (operator === undefined) continue;
      // An excluded bound is the opposite bound, so it widens the other way.
      const lower = /^(?:after|newer)$/iu.test(operator) !== ((minus === "-") !== (excluded.at(-1) ?? false));
      const wider = shiftedDay(Number(match[4] ?? match[11]), Number(match[6] ?? match[8]), Number(match[7] ?? match[10]), lower ? -1 : 1);
      if (wider === null) impossible.add(written);
      else replacements.add(`${written} на ${minus}${operator}:${wider}`);
    }
  }
  if (replacements.size === 0 && impossible.size === 0) return null;
  return new ModelFacingError({
    category: "input",
    code: "AGENT_GMAIL_SEARCH_DATE_INVALID",
    correction: [
      ...(impossible.size === 0 ? [] : [`В ${[...impossible].join(", ")} такого дня нет: укажите существующую дату ГГГГ/ММ/ДД без времени.`]),
      ...(replacements.size === 0 ? [] : [`Замените ${[...replacements].join(", ")}, остальное не меняйте, и повторите поиск. Уже известные письма отбросьте по id.`]),
    ].join(" "),
    reason: "Поиск не выполнен, и это не значит, что писем нет. После даты стоит время: на такой запрос Gmail отвечает пустым списком без ошибки.",
    retryable: true,
    sideEffectStatus: "not_started",
  });
}
