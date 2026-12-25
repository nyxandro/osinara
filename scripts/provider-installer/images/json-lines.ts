/**
 * JSON messages of a Docker Engine stream.
 *
 * Exports:
 * - `readJsonLines`: yields one parsed value per line, however the bytes were cut into chunks.
 */
export async function* readJsonLines(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<unknown> {
  // A chunk may end in the middle of a line and even of one UTF-8 character.
  const decoder = new TextDecoder("utf-8");
  let pending = "";
  for await (const chunk of chunks) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() !== "") yield JSON.parse(line) as unknown;
    }
  }
  pending += decoder.decode();
  // A cut last line fails to parse here, which is how an early end of the stream becomes visible.
  if (pending.trim() !== "") yield JSON.parse(pending) as unknown;
}
