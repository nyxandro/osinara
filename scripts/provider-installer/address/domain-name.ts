/**
 * A domain name out of whatever the person pasted.
 *
 * Exports:
 * - `DomainProblem`: an ordinary obstacle; `retryable` tells whether the same name is worth checking again.
 * - `normalizeDomainInput`: the DNS name of a pasted address, or what is wrong with it.
 * - `readableDomain`: a name the way its owner writes it, Cyrillic instead of `xn--`.
 *
 * Only decoration around the name is dropped (protocol, path, port, quotes). A name is never guessed:
 * a word inside that does not belong there is reported.
 */
import { isIP } from "node:net";
import { domainToASCII, domainToUnicode } from "node:url";

import type { Explanation } from "./explanation.js";

const NAME_MAX_LENGTH = 253;
const LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
/** `domainToASCII` would encode a stray "»" or an emoji into a name nobody has registered. */
const NAME_CHARACTERS = /^[\p{L}\p{M}\p{N}.-]*$/u;
const EXAMPLE = "Например: bot.example.com";

export interface DomainProblem extends Explanation {
  readonly ok: false;
  readonly retryable: boolean;
}

export type DomainName = DomainProblem | { readonly hostname: string; readonly ok: true };

function invalid(message: string, hint: string = `Введите только имя, без лишних слов. ${EXAMPLE}`): DomainProblem {
  return { code: "OSINARA_INSTALL_CUSTOM_HOSTNAME_INVALID", hint, message, ok: false, retryable: false };
}

/** Copying brings invisible characters, quotes, `https://`, a path and a port along with the name. */
function stripDecoration(input: string): string {
  return input
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/^[\s"'`«»„“”<([]+|[\s"'`«»„“”>)\],;.]+$/gu, "")
    .replace(/^(?:https?:\/*|[a-z][a-z0-9+.-]*:\/+|\/+)/iu, "")
    .replace(/[/\\?#].*$/su, "")
    .replace(/:\d*$/u, "")
    .replace(/\s*\.\s*/gu, ".")
    .replace(/\.+$/u, "")
    .trim();
}

function mixesAlphabets(label: string): boolean {
  return /\p{Script=Cyrillic}/u.test(label) && /[a-z]/iu.test(label);
}

export function normalizeDomainInput(input: string): DomainName {
  const name = stripDecoration(input);
  if (name === "") return invalid("Домен не указан");
  if (name.includes("@")) return invalid(`«${name}» похоже на адрес почты, а нужен домен`);
  if (/\s/u.test(name)) return invalid(`В имени «${name}» есть пробел, а в доменах их не бывает`);
  const mixed = name.split(".").find(mixesAlphabets);
  if (mixed !== undefined) {
    return invalid(
      `В слове «${mixed}» перемешаны латинские и русские буквы`,
      "Наберите имя заново в одной раскладке: буквы с, о, а, е в них выглядят одинаково",
    );
  }

  const hostname = domainToASCII(name);
  if (isIP(hostname) !== 0 || isIP(name) !== 0) {
    return invalid(`«${name}» это IP-адрес, а не домен`, "Если домена нет, выберите установку без домена");
  }
  const labels = hostname.split(".");
  if (hostname !== "" && labels.length < 2) {
    return invalid(`«${name}» не полное имя домена`, `Нужно имя целиком, вместе с окончанием. ${EXAMPLE}`);
  }
  const valid = NAME_CHARACTERS.test(name)
    && hostname.length <= NAME_MAX_LENGTH
    && labels.every((label) => LABEL_PATTERN.test(label))
    && !/^\d+$/u.test(labels.at(-1)!);
  if (!valid) {
    return invalid(`«${name}» не может быть именем домена: в нём бывают только буквы, цифры, дефисы и точки`);
  }
  return { hostname, ok: true };
}

export function readableDomain(hostname: string): string {
  return domainToUnicode(hostname) || hostname;
}
