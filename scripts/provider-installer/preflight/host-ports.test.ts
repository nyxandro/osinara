/**
 * Busy ports and their owners.
 *
 * Constructs covered:
 * - `parseListeningSockets`: listening sockets only; property: any address and port survive the kernel's format.
 * - `collectPortListeners`: a server is named by its main process; unreadable and vanished processes.
 * - `describePorts` / `describeEdgePortConflict`: which listeners really take the port Osinara needs.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { HostFiles } from "./host-files.js";
import type { PortListener } from "./host-ports.js";
import {
  collectPortListeners,
  describeEdgePortConflict,
  describePorts,
  parseListeningSockets,
} from "./host-ports.js";

const HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";

function hex(value: number, digits: number): string {
  return value.toString(16).toUpperCase().padStart(digits, "0");
}

/** The kernel's rendering of an address: 32-bit words, each printed as a little-endian number. */
function row(bytes: readonly number[], port: number, inode: number, state = "0A"): string {
  const words = Array.from({ length: bytes.length / 4 }, (_, index) =>
    bytes.slice(index * 4, index * 4 + 4).reverse().map((byte) => hex(byte, 2)).join(""));
  const remote = "0".repeat(bytes.length * 2);
  return `   0: ${words.join("")}:${hex(port, 4)} ${remote}:0000 ${state} 00000000:00000000 00:00000000 00000000     0        0 ${inode} 1 0000000000000000 100 0 0 10 0`;
}

const V6_ANY = Array.from({ length: 16 }, () => 0);

function files(tree: {
  readonly links?: Readonly<Record<string, string>>;
  readonly lists?: Readonly<Record<string, readonly string[]>>;
  readonly texts: Readonly<Record<string, string>>;
}): HostFiles {
  return {
    filesystem: async () => null,
    isDirectory: async () => false,
    listDirectory: async (path) => tree.lists?.[path] ?? null,
    readLink: async (path) => tree.links?.[path] ?? null,
    readText: async (path) => tree.texts[path] ?? null,
  };
}

describe("parseListeningSockets", () => {
  it("skips connections that are not listening", () => {
    const table = [HEADER, row([0, 0, 0, 0], 443, 11), row([10, 0, 0, 5], 443, 12, "01"), ""].join("\n");

    expect(parseListeningSockets(table)).toEqual([{ address: "0.0.0.0", inode: "11", port: 443 }]);
  });

  it("reads any IPv4 address and port back from the kernel's format", () => {
    const octets = fc.array(fc.integer({ max: 255, min: 0 }), { maxLength: 4, minLength: 4 });
    fc.assert(fc.property(octets, fc.integer({ max: 65_535, min: 1 }), (address, port) => {
      const mapped = [...Array.from({ length: 10 }, () => 0), 255, 255, ...address];
      const expected = [{ address: address.join("."), inode: "7", port }];
      expect(parseListeningSockets(row(address, port, 7))).toEqual(expected);
      expect(parseListeningSockets(row(mapped, port, 7))).toEqual(expected);
    }));
  });

  it("shortens IPv6 addresses the usual way", () => {
    const loopback = [...V6_ANY.slice(1), 1];

    expect(parseListeningSockets(row(V6_ANY, 80, 1))[0]?.address).toBe("::");
    expect(parseListeningSockets(row(loopback, 80, 1))[0]?.address).toBe("::1");
  });
});

describe("collectPortListeners", () => {
  it("names a server by its main process and ignores other ports", async () => {
    const found = await collectPortListeners(files({
      links: {
        "/proc/200/fd/6": "socket:[50]",
        "/proc/90/fd/3": "/dev/null",
        "/proc/90/fd/6": "socket:[50]",
      },
      lists: { "/proc": ["200", "90", "self"], "/proc/200/fd": ["6"], "/proc/90/fd": ["3", "6"] },
      texts: {
        "/proc/200/comm": "nginx-worker\n",
        "/proc/90/comm": "nginx\n",
        "/proc/net/tcp": [HEADER, row([0, 0, 0, 0], 443, 50), row([0, 0, 0, 0], 22, 51)].join("\n"),
      },
    }), [443]);

    expect(found).toEqual([{ address: "0.0.0.0", pid: 90, port: 443, processName: "nginx" }]);
  });

  it("still reports the port when the owner cannot be read", async () => {
    const found = await collectPortListeners(files({
      lists: { "/proc": ["1"] },
      texts: { "/proc/net/tcp6": [HEADER, row(V6_ANY, 8082, 60)].join("\n") },
    }), [8082]);

    expect(found).toEqual([{ address: "::", pid: null, port: 8082, processName: null }]);
  });
});

describe("port report", () => {
  const listener = (port: number, address: string, processName: string | null = "nginx"): PortListener =>
    ({ address, pid: 1, port, processName });

  it("leaves free ports without an explanation", () => {
    const report = describePorts([]);

    expect([report.edge, report.http, report.https].map((status) => status.explanation)).toEqual([null, null, null]);
    expect(describeEdgePortConflict(report)).toBeNull();
  });

  it("names every owner once and keeps the raw listeners", () => {
    const report = describePorts([listener(443, "0.0.0.0"), listener(443, "::"), listener(443, "10.0.0.1", null)]);

    expect(report.https.owners).toHaveLength(3);
    expect(report.https.explanation?.match(/nginx/gu)).toHaveLength(1);
    expect(report.http.owners).toHaveLength(0);
  });

  it("takes the local entrance as busy only where it would really collide", () => {
    expect(describeEdgePortConflict(describePorts([listener(8082, "10.0.0.1"), listener(8082, "::1")]))).toBeNull();
    for (const address of ["127.0.0.1", "0.0.0.0", "::"]) {
      expect(describeEdgePortConflict(describePorts([listener(8082, address)]))).toMatchObject({
        code: "OSINARA_HOST_PORT_TAKEN", severity: "block",
      });
    }
  });
});
