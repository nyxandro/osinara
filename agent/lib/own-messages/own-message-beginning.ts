/**
 * The first words of an own message, by which the server knows that the right one is about to be deleted (#641).
 *
 * Exports:
 * - `beginsWith`: whether a message begins with the quoted words as a person reads them.
 * - `otherMessageRefusal`: another message stands under the number; tells which ones do begin with the words.
 * - `severalMessagesRefusal`: the words fit more than one message, and the number may be a guess.
 *
 * Key constructs:
 * - A private chat shows the model no numbers of its own messages: on 27.12.2026 it counted one in mind, was off by one
 *   and deleted the neighbour. Telegram gives a deleted message back to nobody, so a number alone is not enough.
 * - Only letters and digits are compared: the history keeps markup, links and tags, a person quotes what they see, and
 *   the model writes either. The quotation may stop anywhere, so an address or a tag cut by its end is left out too.
 * - Only tags of message markup are left out: «Map<string>» and «x<y» are words.
 */
import { ModelFacingError } from "../model-facing-error.js";

const MARKUP_TAGS = [
  "a", "b", "blockquote", "br", "code", "details", "i", "ins", "p", "pre", "s", "sub", "summary", "sup", "tg-button", "tg-button-row", "tg-collage",
  "tg-slideshow", "tg-time", "u",
] as const;
/** Tags, addresses of links and service lines: written in the text, not read in the chat. */
const UNSEEN_PATTERN = new RegExp(`</?(?:${MARKUP_TAGS.join("|")})(?=[\\s/>])[^<>]*>|\\]\\([^)]*\\)|\\[\\[[a-z][^\\]]*\\]\\]`, "giu");
/** The same, cut off by the end of a quotation; a tag's own name may be cut too. */
const CUT_OFF_PATTERN = new RegExp(`(?:</?(?:${MARKUP_TAGS.join("|")})(?:\\s+[a-z][a-z-]*(?:=[^<>]*)?)?|\\]\\([^)]*|\\[\\[[^\\]]*)$`, "iu");
const CUT_OFF_NAME_PATTERN = /<\/?([a-z-]*)$/iu;
const NOT_READ_ALOUD_PATTERN = /[^\p{L}\p{N}]+/gu;
const SHOWN_BEGINNING_MAX_CHARACTERS = 120;
const NAMED_MATCHES_MAX = 5;

function letters(text: string): string {
  return text.normalize("NFC").replace(UNSEEN_PATTERN, "").replace(NOT_READ_ALOUD_PATTERN, "").toLowerCase().replaceAll("ё", "е");
}

/** The quotation without a piece of markup its end has cut; words after «<» stay: «x<z» is not «x<y». */
function withoutCutOff(beginning: string): string {
  const name = CUT_OFF_NAME_PATTERN.exec(beginning);
  if (name !== null && MARKUP_TAGS.some((tag) => tag.startsWith(name[1]!.toLowerCase()))) return beginning.slice(0, name.index);
  return beginning.replace(CUT_OFF_PATTERN, "");
}

export function beginsWith(text: string, beginning: string): boolean {
  const said = letters(text);
  const quoted = letters(beginning);
  // A lone «👍» has nothing to compare but itself.
  if (quoted === "") return said === "" && text.trim().startsWith(beginning.trim());
  const whole = letters(withoutCutOff(beginning));
  return said.startsWith(quoted) || (whole !== "" && said.startsWith(whole));
}

function shownBeginning(text: string): string {
  const characters = Array.from(text.replace(UNSEEN_PATTERN, "").replace(/\s+/gu, " ").trim());
  return characters.length <= SHOWN_BEGINNING_MAX_CHARACTERS ? characters.join("") : `${characters.slice(0, SHOWN_BEGINNING_MAX_CHARACTERS).join("")}…`;
}

function refusal(code: string, reason: string, correction: string): ModelFacingError {
  return new ModelFacingError({ category: "input", code, correction, reason, retryable: true, sideEffectStatus: "not_started" });
}

function correctionFor(numbers: readonly string[]): string {
  if (numbers.length === 1) return `С названных слов начинается твоё сообщение ${numbers[0]}. Если удалить просят его, повтори вызов с этим номером и теми же словами.`;
  if (numbers.length > 1) {
    return `С названных слов начинаются твои сообщения, от новых к старым: ${numbers.slice(0, NAMED_MATCHES_MAX).join(", ")}. Повтори вызов с номером нужного и назови больше его слов; если неясно, о каком говорит человек, спроси.`;
  }
  return "Среди твоих ответов за последние 48 часов с названных слов не начинается ни один. Если человек говорит именно о сообщении, начало которого показано выше, повтори вызов с его первыми словами. Сообщения сценариев и напоминаний по номеру не найти: последнее из них — \"last\", на другое попроси ответить реплаем. Если нужного не видно, ничего не удаляй и попроси реплай.";
}

/** `found` is what stands under the number, or null when it is nothing of the agent's. */
export function otherMessageRefusal(
  found: { readonly contentText: string } | null,
  number: string | null,
  numbers: readonly string[],
): ModelFacingError {
  const named = number === null ? "это сообщение" : `сообщение ${number}`;
  return refusal(
    "AGENT_OWN_MESSAGE_OTHER_TEXT",
    found === null
      ? `Ничего не удалено: под номером ${number} твоего сообщения нет.`
      : `Ничего не удалено: ${named} начинается с других слов — «${shownBeginning(found.contentText)}».`,
    correctionFor(numbers),
  );
}

export function severalMessagesRefusal(numbers: readonly string[]): ModelFacingError {
  return refusal(
    "AGENT_OWN_MESSAGE_SEVERAL_MATCH",
    `Ничего не удалено: с этих слов начинаются несколько твоих сообщений, от новых к старым: ${numbers.slice(0, NAMED_MATCHES_MAX).join(", ")}.`,
    "В этом чате номера своих сообщений ты не видишь, поэтому одного номера мало. Назови в startsWith больше слов, чтобы подходило только нужное. Если начала одинаковые или неясно, о каком говорит человек, попроси его ответить на нужное сообщение реплаем и тогда передай \"pointed\".",
  );
}
