/**
 * The card Telegram shows under a plain message with a link (#635).
 *
 * Export:
 * - `linkPreviewOptions`: what a plain message sends about its card.
 *
 * Key constructs:
 * - Telegram draws a card of the first link alone. Under one link it is fine; under several it hides that there are
 *   others and takes more room than the words (owner's decision, 2026-12-23).
 * - Telegram links bare site names itself, so they count too. A file name such as `report.pdf` counts as well: the
 *   worst of it is one message without a card.
 * - A rich message takes no such option (`sendRichMessage`, Bot API 10.5), and Telegram seems to draw no card under it:
 *   of the bot's messages with links that came back in updates, none of 20 rich ones named a card and 4 of 5 plain did.
 */
const PATH = "(?:(?!https?:\\/\\/)[^\\s<>«»\"'`])";
// Cyrillic site names are told by their zone: «т.е.» and «ул.Ленина» are not addresses.
const BARE_NAME = "(?:(?:[a-z0-9-]+\\.)+[a-z]{2,}|(?:[а-яё0-9-]+\\.)+(?:рф|рус|москва|онлайн|сайт|дети))";
const ADDRESS = new RegExp(`(?:https?:\\/\\/|www\\.)${PATH}+|(?<![@\\p{L}\\p{N}_.\\-/])${BARE_NAME}(?![\\p{L}\\p{N}@-])(?:\\/${PATH}*)?`, "giu");
const LINKS_WITH_CARD = 1;

/** One spelling of an address: without the scheme, the marks of the sentence after it and a bracket opened before it. */
function addressOf(written: string): string {
  let address = written.toLowerCase().replace(/^https?:\/\//u, "");
  for (;;) {
    const trimmed = address.replace(/[.,;:!?/]+$/u, "");
    const unpaired = trimmed.endsWith(")") && trimmed.split("(").length < trimmed.split(")").length;
    if (trimmed === address && !unpaired) return address;
    address = unpaired ? trimmed.slice(0, -1) : trimmed;
  }
}

export function linkPreviewOptions(text: string): { readonly link_preview_options?: { readonly is_disabled: true } } {
  const links = new Set((text.match(ADDRESS) ?? []).map(addressOf));
  return links.size > LINKS_WITH_CARD ? { link_preview_options: { is_disabled: true } } : {};
}
