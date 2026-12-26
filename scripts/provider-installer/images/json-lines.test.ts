/**
 * Docker Engine stream parsing tests.
 *
 * Constructs covered:
 * - `readJsonLines`: the same messages come out however the network cut the bytes.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { readJsonLines } from "./json-lines.js";

async function* chunksOf(bytes: Buffer, cuts: readonly number[]): AsyncGenerator<Uint8Array> {
  const edges = [0, ...cuts.map((cut) => cut % (bytes.byteLength + 1)).sort((a, b) => a - b), bytes.byteLength];
  for (let index = 1; index < edges.length; index += 1) yield bytes.subarray(edges[index - 1], edges[index]);
}

async function collect(bytes: Buffer, cuts: readonly number[]): Promise<unknown[]> {
  const values: unknown[] = [];
  for await (const value of readJsonLines(chunksOf(bytes, cuts))) values.push(value);
  return values;
}

describe("readJsonLines", () => {
  it("restores every message from any split, inside a line or a character", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({ id: fc.string({ unit: "binary" }), current: fc.integer() }), { maxLength: 8 }),
      fc.array(fc.nat(), { maxLength: 12 }),
      fc.constantFrom("\n", "\r\n"),
      async (messages, cuts, newline) => {
        const bytes = Buffer.from(messages.map((message) => JSON.stringify(message) + newline).join(""), "utf8");
        expect(await collect(bytes, cuts)).toEqual(messages);
      },
    ));
  });

  it("does not pass a cut last message off as the end", async () => {
    await expect(collect(Buffer.from('{"status":"Waiting"}\r\n{"status":"Down'), [])).rejects.toThrow(SyntaxError);
  });
});
