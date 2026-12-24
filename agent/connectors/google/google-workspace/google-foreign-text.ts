/**
 * Whose text a Google read brings (#637).
 *
 * Export:
 * - `googleForeignText`: the author of what the command returns, or null for the account's own data (labels, settings,
 *   identifiers without text).
 *
 * A route is the command's leading words, exactly as the reviewed allowlist matches them.
 */
import type { ForeignText } from "../../host/tools.js";

const NOT_THE_APPLICATION = "possibly other people, never the application";
// A sent letter, a letter to oneself and a thread hold the person's own words: the sender says whose they are.
const LETTERS: ForeignText = {
  correspondence: true, origin: "The text below was written by the sender each letter names, not by the application",
};
const EVENTS: ForeignText = { correspondence: true, origin: `Whoever created these events wrote the text below: ${NOT_THE_APPLICATION}` };
const DOCUMENT: ForeignText = { correspondence: false, origin: `The authors of this document wrote the text below: ${NOT_THE_APPLICATION}` };
const COMMENTS: ForeignText = { correspondence: true, origin: `The authors of these comments wrote the text below: ${NOT_THE_APPLICATION}` };
const ACCESS_REQUESTS: ForeignText = {
  correspondence: true, origin: "The people asking for access wrote the text below, not your person and not the application",
};

const AUTHORS: ReadonlyArray<readonly [route: string, author: ForeignText]> = [
  ["gmail +read", LETTERS],
  ["gmail +triage", LETTERS],
  ["gmail users messages get", LETTERS],
  ["gmail users threads get", LETTERS],
  // Each thread comes with the opening words of its last letter.
  ["gmail users threads list", LETTERS],
  ["calendar +agenda", EVENTS],
  ["calendar events get", EVENTS],
  ["calendar events instances", EVENTS],
  ["calendar events list", EVENTS],
  ["docs documents get", DOCUMENT],
  ["sheets +read", DOCUMENT],
  ["sheets spreadsheets get", DOCUMENT],
  ["sheets spreadsheets getByDataFilter", DOCUMENT],
  ["sheets spreadsheets values batchGet", DOCUMENT],
  ["sheets spreadsheets values batchGetByDataFilter", DOCUMENT],
  ["sheets spreadsheets values get", DOCUMENT],
  ["drive accessproposals get", ACCESS_REQUESTS],
  ["drive accessproposals list", ACCESS_REQUESTS],
  ["drive comments get", COMMENTS],
  ["drive comments list", COMMENTS],
  ["drive replies get", COMMENTS],
  ["drive replies list", COMMENTS],
];

export function googleForeignText(argv: readonly string[]): ForeignText | null {
  const found = AUTHORS.find(([route]) => route.split(" ").every((word, index) => argv[index] === word));
  return found === undefined ? null : found[1];
}
