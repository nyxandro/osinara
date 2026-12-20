/**
 * Encoded data in tool results (#615).
 *
 * Constructs covered:
 * - A Gmail message read through the raw API loses its base64url body, and nothing else of its JSON.
 * - Base64 wrapped in lines, as mail files and PEM carry it, is omitted up to its last short line.
 * - Base64 whose slashes a JSON encoder escaped is omitted too.
 * - Text, short tokens, single-letter runs, lowercase hex, lists of identifiers and words chained by
 *   dashes stay as they were.
 * - Text and error outputs are cleaned; file and image parts a model looks at are not.
 * - Property: ordinary text around any number of encoded runs is kept exactly, each run becomes a note.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { ToolResultOutput } from "./tool-calls.js";
import { encodedDataNote, ENCODED_DATA_MIN_CHARACTERS, omitEncodedData, omitEncodedText } from "./tool-output-encoded-data.js";

// Bytes no text has; the same bytes every run.
function bytes(count: number): Buffer {
  return Buffer.from(Array.from({ length: count }, (_, index) => (index * 7_919 + 13) % 256));
}

function wrap(encoded: string, width: number, separator = "\n"): string {
  return encoded.match(new RegExp(`.{1,${width}}`, "gu"))!.join(separator);
}

describe("encoded data in tool results", () => {
  // Production, 20 December 2026: `gmail users messages get` put 175 663 characters of base64url into
  // the chat's history and the chat never answered again.
  it("omits the base64url body of a Gmail message and keeps the rest of its JSON (#615)", () => {
    const body = bytes(131_748).toString("base64url");
    const stdout = JSON.stringify({ id: "15bbefffa41775bf", payload: { mimeType: "text/html", parts: [{ body: { data: body, size: 131_748 } }] } }, null, 2);
    const output: ToolResultOutput = { type: "json", value: { completed: true, stderr: "", stdout } };

    const result = omitEncodedData(output);

    expect(result.omittedCharacters).toBe(body.length);
    expect(result.output).toEqual({ type: "json", value: { completed: true, stderr: "", stdout: stdout.replace(body, encodedDataNote(body.length)) } });
  });

  it("omits base64 wrapped in lines up to its last short line", () => {
    const encoded = bytes(6_000).toString("base64");
    const wrapped = wrap(encoded, 76, "\r\n");
    const lines = wrapped.split("\r\n");
    const full = lines.slice(0, -1).join("\r\n");
    const text = `Content-Transfer-Encoding: base64\r\n\r\n${wrapped}\r\n--boundary--`;

    expect(omitEncodedText(text)).toEqual({
      omittedCharacters: full.length,
      text: `Content-Transfer-Encoding: base64\r\n\r\n${encodedDataNote(full.length)}\r\n${lines.at(-1)}\r\n--boundary--`,
    });
  });

  it("omits base64 whose slashes a JSON encoder escaped", () => {
    const escaped = bytes(4_000).toString("base64").replaceAll("/", "\\/");
    const text = `{"file":{"name":"scan.pdf","content":"${escaped}"}}`;

    expect(omitEncodedText(text)).toEqual({
      omittedCharacters: escaped.length,
      text: `{"file":{"name":"scan.pdf","content":"${encodedDataNote(escaped.length)}"}}`,
    });
  });

  // A backslash escaped before a slash belongs to the JSON, not to the encoded run.
  it("keeps the JSON valid when an escaped backslash stands before the encoded run", () => {
    const encoded = bytes(4_000).toString("base64");
    const text = JSON.stringify({ data: `\\/${encoded}` });

    const result = omitEncodedText(text);

    expect(result.omittedCharacters).toBe(encoded.length + 1);
    expect(JSON.parse(result.text)).toEqual({ data: `\\${encodedDataNote(encoded.length + 1)}` });
  });

  it.each([
    ["Russian text", "Привет! Это обычное письмо, в нём нет закодированных данных. ".repeat(200)],
    ["a token shorter than the limit", `Authorization: Bearer ${bytes(ENCODED_DATA_MIN_CHARACTERS * 3 / 4 - 3).toString("base64url")}`],
    ["a run of one letter", "x".repeat(10_000)],
    ["lowercase hex", bytes(5_000).toString("hex")],
    ["identifiers one per line", Array.from({ length: 300 }, (_, index) => `550e8400-e29b-41d4-a716-${String(index).padStart(12, "0")}`).join("\n")],
    ["a line of dashes", "-".repeat(8_000)],
    ["words chained by dashes", Array.from({ length: 700 }, (_, index) => `Item${index}-Name`).join("-")],
  ])("keeps %s as it was", (_case, text) => {
    expect(omitEncodedText(text)).toEqual({ omittedCharacters: 0, text });
    const output: ToolResultOutput = { type: "text", value: text };
    expect(omitEncodedData(output).output).toBe(output);
  });

  it("cleans text and error outputs and leaves file and image parts alone", () => {
    const encoded = bytes(4_000).toString("base64");
    const image = { type: "image-data" as const, data: encoded, mediaType: "image/png" };

    expect(omitEncodedData({ type: "error-text", value: `failed: ${encoded}` }).output)
      .toEqual({ type: "error-text", value: `failed: ${encodedDataNote(encoded.length)}` });
    expect(omitEncodedData({ type: "content", value: [{ type: "text", text: encoded }, image] }).output)
      .toEqual({ type: "content", value: [{ type: "text", text: encodedDataNote(encoded.length) }, image] });
  });
});

// What a tool result carries besides encoded data: any text people and services write, short tokens
// (keys, JWTs, file ids), always split by spaces or line starts.
const word = fc.oneof(
  fc.string({ maxLength: 12, minLength: 1, unit: "grapheme" }),
  fc.uint8Array({ maxLength: 1_500, minLength: 1 }).chain((token) =>
    fc.constantFrom(Buffer.from(token).toString("base64"), Buffer.from(token).toString("base64url"))),
);
const ordinary = fc.array(fc.tuple(word, fc.constantFrom(" ", ", ", ". ", " — ", "\n- ")), { maxLength: 8, minLength: 1 })
  .map((pieces) => pieces.map(([text, separator]) => `${text}${separator}`).join(""));
// A wrapped run ends with a blank line, as in a mail file: a token alone on the next line could
// otherwise be one more line of the run.
const encodedRun = fc.record({
  data: fc.uint8Array({ maxLength: 9_000, minLength: 3_100 }),
  form: fc.constantFrom("base64", "base64url", "escapedSlashes", "wrapped64", "wrapped76", "wrapped76crlf"),
}).map(({ data, form }) => {
  const encoded = Buffer.from(data).toString(form === "base64url" ? "base64url" : "base64");
  if (form === "base64" || form === "base64url") return { after: " ", before: " ", text: encoded };
  if (form === "escapedSlashes") return { after: " ", before: " ", text: encoded.replaceAll("/", "\\/") };
  const text = wrap(encoded, form === "wrapped64" ? 64 : 76, form === "wrapped76crlf" ? "\r\n" : "\n");
  return { after: "\n\n", before: "\n", text };
});

// The documented rule, applied to a run the test placed itself: a run of the limit or longer that
// mixes upper and lower letters and digits and uses 50 different characters becomes a note; of
// wrapped lines, the full-width ones do.
function expectedRun(run: { text: string }): string {
  const separator = run.text.includes("\r\n") ? "\r\n" : "\n";
  const lines = run.text.split(separator);
  const full = lines.filter((line) => line.length === lines[0]!.length).join(separator);
  const rest = run.text.slice(full.length);
  const encoded = full.length >= ENCODED_DATA_MIN_CHARACTERS && new Set(full).size >= 50
    && /[A-Z]/u.test(full) && /[a-z]/u.test(full) && /\d/u.test(full);
  return encoded ? `${encodedDataNote(full.length)}${rest}` : run.text;
}

describe("encoded data property", () => {
  it("keeps ordinary text exactly and turns each encoded run into a note", () => {
    fc.assert(fc.property(ordinary, fc.array(fc.tuple(encodedRun, ordinary), { maxLength: 3 }), (head, rest) => {
      const text = head + rest.map(([run, after]) => `${run.before}${run.text}${run.after}${after}`).join("");
      const expected = head + rest.map(([run, after]) => `${run.before}${expectedRun(run)}${run.after}${after}`).join("");

      expect(omitEncodedText(text).text).toBe(expected);
    }), { examples: [["\"data\": \"", [[{ after: "\"", before: "\"", text: bytes(131_748).toString("base64url") }, ", \"size\": 131748 "]]]] });
  });
});
