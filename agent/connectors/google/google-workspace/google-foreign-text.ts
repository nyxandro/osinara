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

const LETTERS: ForeignText = { author: "The senders of these letters", correspondence: true };
// A thread holds the person's own answers too.
const CORRESPONDENCE: ForeignText = { ...LETTERS, mayBePersonsOwn: true };
const EVENTS: ForeignText = { author: "Whoever created these events", correspondence: true, mayBePersonsOwn: true };
const DOCUMENT: ForeignText = { author: "The authors of this document", correspondence: false, mayBePersonsOwn: true };
const COMMENTS: ForeignText = { author: "The authors of these comments", correspondence: true, mayBePersonsOwn: true };

const AUTHORS: ReadonlyArray<readonly [route: string, author: ForeignText]> = [
  ["gmail +read", LETTERS],
  ["gmail +triage", LETTERS],
  ["gmail users messages get", LETTERS],
  ["gmail users threads get", CORRESPONDENCE],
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
  ["drive comments get", COMMENTS],
  ["drive comments list", COMMENTS],
  ["drive replies get", COMMENTS],
  ["drive replies list", COMMENTS],
];

export function googleForeignText(argv: readonly string[]): ForeignText | null {
  const found = AUTHORS.find(([route]) => route.split(" ").every((word, index) => argv[index] === word));
  return found === undefined ? null : found[1];
}
