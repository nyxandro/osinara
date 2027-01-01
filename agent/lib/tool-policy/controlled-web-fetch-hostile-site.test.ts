/**
 * A site that answers so as to bring the reader down.
 *
 * Constructs covered:
 * - More content codings than undici accepts, with the connection cut before the body: undici below 8.12.2
 *   raised that as an unhandled error and ended the whole process, although the call itself was caught
 *   (GHSA-xjj6-f33q-929c). Vitest fails the run on an unhandled error, so the refusal alone is not enough.
 */
import { connect, createServer, type AddressInfo, type Server } from "node:net";

import { fetch, ProxyAgent } from "undici";
import { afterEach, describe, expect, it } from "vitest";

import { createControlledWebFetch } from "./controlled-web-fetch.js";

const TOO_MANY_CODINGS = Array.from({ length: 6 }, () => "gzip").join(", ");
// The late error comes after the call has already failed.
const LATE_ERROR_WAIT_MS = 300;
const servers: Server[] = [];

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe("web fetch of a hostile site", () => {
  it("survives an answer with too many content codings that breaks off", async () => {
    const sitePort = await listen(createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => {
        socket.write(`HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-encoding: ${TOO_MANY_CODINGS}\r\ncontent-length: 100\r\n\r\n`);
        setTimeout(() => socket.destroy(), 20);
      });
    }));
    const proxyPort = await listen(createServer((client) => {
      client.on("error", () => undefined);
      client.once("data", () => {
        const site = connect(sitePort, "127.0.0.1", () => {
          client.write("HTTP/1.1 200 OK\r\n\r\n");
          client.pipe(site).pipe(client);
        });
        site.on("error", () => undefined);
        site.on("close", () => client.destroy());
      });
    }));
    const dispatcher = new ProxyAgent({ proxyTunnel: true, uri: `http://127.0.0.1:${proxyPort}` });
    const execute = createControlledWebFetch({ dispatcher, fetch });

    await expect(execute({ format: "extracted_text", timeout: 5, url: "http://hostile.example/" })).rejects.toThrow(/^AGENT_WEB_FETCH_/u);
    await new Promise((resolve) => setTimeout(resolve, LATE_ERROR_WAIT_MS));
    await dispatcher.destroy();
  });
});
