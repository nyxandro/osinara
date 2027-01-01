/**
 * What both search providers share: the query and the bounded reading of an answer.
 *
 * Exports:
 * - `WebSearchQuery`: one checked query.
 * - `readSearchBody`: the answer's text, refused above the size limit.
 */
import { searchError } from "./web-search-errors.js";

const SEARCH_MAX_RESPONSE_BYTES = 512 * 1024;

export interface WebSearchQuery {
  readonly numResults: number;
  readonly query: string;
}

export async function readSearchBody(response: Response): Promise<string> {
  if (!response.body) throw searchError();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > SEARCH_MAX_RESPONSE_BYTES) throw searchError("AGENT_WEB_SEARCH_RESPONSE_TOO_LARGE");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}
