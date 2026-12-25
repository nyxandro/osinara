/**
 * Let's Encrypt refusal tests.
 *
 * Constructs covered:
 * - `parseAcmeFailure`: the kind of refusal and what follows from it, the newest relevant line among
 *   access log lines and other sites, tolerance to anything else in the log.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { parseAcmeFailure } from "./acme-failure.js";

const NAME = "bot.example.com";

/** Shape of Traefik v3.7.12: the lego error is wrapped and ends with a line break. */
function line(problem: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    level: "error",
    providerName: "letsencrypt.acme",
    acmeCA: "https://acme-v02.api.letsencrypt.org/directory",
    routerName: "osinara@file",
    rule: `Host(\`${NAME}\`)`,
    error: `unable to generate a certificate for the domains [${NAME}]: error: one or more domains had a problem:\n[${NAME}] ${problem}\n`,
    domains: [NAME],
    time: "2026-12-24T19:00:10Z",
    message: "Unable to obtain ACME certificate for domains",
    ...overrides,
  });
}
const refused = (type: string, detail: string): string =>
  `invalid authorization: acme: error: 400 :: urn:ietf:params:acme:error:${type} :: ${detail}`;
const limited = (detail: string): string =>
  `acme: error: 429 :: POST :: https://acme-v02.api.letsencrypt.org/acme/new-order :: urn:ietf:params:acme:error:rateLimited :: ${detail}: see https://letsencrypt.org/docs/rate-limits/`;

describe("parseAcmeFailure", () => {
  it.each([
    ["port-closed", refused("connection", "8.8.4.4: Timeout during connect (likely firewall problem)")],
    ["port-closed", refused("connection", "8.8.4.4: Connection refused")],
    ["port-closed", refused("connection", "8.8.4.4: Connection reset by peer")],
    ["port-closed", refused("connection", "During secondary validation: 8.8.4.4: Timeout during connect (likely firewall problem)")],
    ["dns", refused("dns", `DNS problem: NXDOMAIN looking up A for ${NAME} - check that a DNS record exists for this domain`)],
    ["dns", refused("dns", `DNS problem: SERVFAIL looking up A for ${NAME} - the domain's nameservers may be malfunctioning`)],
    ["dns", refused("dns", `DNS problem: looking up A for ${NAME}: DNSSEC: Bogus`)],
    ["caa", refused("caa", `CAA record for ${NAME} prevents issuance`)],
    ["other-server", refused("unauthorized", "Cannot negotiate ALPN protocol \"acme-tls/1\" for tls-alpn-01 challenge")],
    ["other-server", refused("tls", "remote error: tls: unrecognized name")],
    ["rate-limited", limited("too many new orders (300) from this account in the last 3h0m0s, retry after 2026-12-24 20:00:00 UTC")],
    ["unknown", refused("rejectedIdentifier", `Invalid identifiers requested :: Cannot issue for "${NAME}"`)],
    ["unknown", "cannot get ACME client get directory at 'https://acme-v02.api.letsencrypt.org/directory': dial tcp: i/o timeout"],
  ])("recognises %s in: %s", (kind, problem) => {
    const failure = parseAcmeFailure(line(problem));
    expect(failure).toMatchObject({ kind, message: expect.stringMatching(/[а-я]/u), hint: expect.stringMatching(/[а-я]/u) });
    expect(failure?.detail).toContain(problem);
  });

  it("gives different advice for a closed port and for one closed to some countries", () => {
    const [closed, partly] = ["", "During secondary validation: "]
      .map((prefix) => parseAcmeFailure(line(refused("connection", `${prefix}8.8.4.4: Timeout during connect`))));
    expect(closed?.hint).not.toBe(partly?.hint);
  });

  it.each([
    ["shared-name", `too many certificates (250000) already issued for "sslip.io" in the last 168h0m0s, retry after 2026-12-25 03:21:07 UTC`],
    ["same-name", "too many certificates (5) already issued for this exact set of identifiers in the last 168h0m0s, retry after 2026-12-25 03:21:07 UTC"],
    ["failed-attempts", `too many failed authorizations (5) for "${NAME}" in the last 1h0m0s, retry after 2026-12-25 03:21:07 UTC`],
  ])("tells the limit %s and when it ends", (limit, detail) => {
    expect(parseAcmeFailure(line(limited(detail)))).toMatchObject({
      kind: "rate-limited",
      limit,
      message: expect.stringContaining("25.12.2026 03:21"),
      retryAfter: new Date("2026-12-25T03:21:07Z"),
    });
  });

  it("answers for the last attempt, not for the first line", () => {
    const log = [
      line(refused("dns", "DNS problem: NXDOMAIN")),
      line(refused("connection", "Connection refused"), { time: "2026-12-24T19:05:00Z" }),
    ].join("\n");
    expect(parseAcmeFailure(log)).toMatchObject({ at: new Date("2026-12-24T19:05:00Z"), kind: "port-closed" });
  });

  it("leaves out earlier attempts and other sites behind the same Traefik", () => {
    const log = line(refused("connection", "Connection refused"));
    const since = (time: string, hostname = NAME) => ({ hostname, since: new Date(time) });
    expect(parseAcmeFailure(log, since("2026-12-24T19:00:10.900Z"))).not.toBeNull();
    expect(parseAcmeFailure(log, since("2026-12-24T19:00:11Z"))).toBeNull();
    expect(parseAcmeFailure(log, since("2026-12-24T19:00:00Z", "example.com"))).toBeNull();
    expect(parseAcmeFailure(log, since("2026-12-24T19:00:00Z", "shop.example.com"))).toBeNull();
  });

  it("finds the site of a failed renewal in the message", () => {
    const log = line(refused("connection", "Connection refused"), {
      domains: undefined,
      message: `Error renewing ACME certificate: {${NAME} []}`,
    });
    expect(parseAcmeFailure(log, { hostname: NAME, since: new Date(0) })).toMatchObject({ kind: "port-closed" });
    expect(parseAcmeFailure(log, { hostname: "other.example.com", since: new Date(0) })).toBeNull();
  });

  it("is not fooled by what strangers request", () => {
    const request = JSON.stringify({
      RequestPath: "/Unable to obtain ACME certificate urn:ietf:params:acme:error:caa :: x",
      level: "info",
      message: "",
      msg: "Unable to obtain ACME certificate for domains",
      time: "2026-12-24T19:00:10Z",
    });
    expect(parseAcmeFailure(request)).toBeNull();
  });

  it("finds the refusal among any other output, with or without a container prefix", () => {
    fc.assert(fc.property(
      fc.array(fc.oneof(fc.string(), fc.json(), fc.constant("{ broken"))),
      fc.array(fc.oneof(fc.string(), fc.json())),
      fc.constantFrom("", "traefik-1  | "),
      (before, after, prefix) => {
        const log = [...before, `${prefix}${line(refused("caa", "CAA record prevents issuance"))}`, ...after].join("\n");
        expect(parseAcmeFailure(log)).toMatchObject({ kind: "caa" });
      },
    ));
    expect(parseAcmeFailure("")).toBeNull();
  });
});
