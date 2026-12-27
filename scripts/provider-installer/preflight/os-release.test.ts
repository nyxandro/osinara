/**
 * Reading os-release.
 *
 * Constructs covered:
 * - Real files of Ubuntu and Debian, a system without a version, a file without an identity.
 * - Property: any value quoted by the rules of os-release(5) is read back unchanged.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { parseOsRelease } from "./os-release.js";

describe("parseOsRelease", () => {
  it("reads quoted and bare values", () => {
    const text = [
      "PRETTY_NAME=\"Ubuntu 24.04.3 LTS\"", "NAME=\"Ubuntu\"", "VERSION_ID=\"24.04\"", "ID=ubuntu", "ID_LIKE=debian", "",
    ].join("\n");

    expect(parseOsRelease(text)).toEqual({
      id: "ubuntu", idLike: ["debian"], prettyName: "Ubuntu 24.04.3 LTS", versionId: "24.04",
    });
  });

  it("keeps a missing version missing", () => {
    expect(parseOsRelease("ID=debian\nPRETTY_NAME=\"Debian GNU/Linux forky/sid\"\n")).toEqual({
      id: "debian", idLike: [], prettyName: "Debian GNU/Linux forky/sid", versionId: null,
    });
  });

  it("concludes nothing from a file without an identity", () => {
    expect(parseOsRelease("# comment\nNAME=Something\n")).toBeNull();
    expect(parseOsRelease("")).toBeNull();
  });

  it("reads back any value quoted by the format's rules", () => {
    const value = fc.string({ minLength: 1 }).filter((text) => !/[\r\n]/u.test(text));
    fc.assert(fc.property(value, (prettyName) => {
      const quoted = prettyName.replace(/["$`\\]/gu, "\\$&");
      expect(parseOsRelease(`ID=ubuntu\nPRETTY_NAME="${quoted}"\n`)?.prettyName).toBe(prettyName);
    }));
  });
});
