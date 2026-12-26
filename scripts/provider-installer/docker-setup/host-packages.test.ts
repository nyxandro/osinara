/**
 * Packages for missing programs.
 *
 * Constructs covered:
 * - Every program the check before installation can miss has a package.
 * - Programs of one package are installed once; an unknown one is an explicit error.
 */
import { describe, expect, it } from "vitest";

import { UPDATER_HOST_COMMANDS } from "../updater-installation.js";
import { packagesForCommands } from "./host-packages.js";

describe("packagesForCommands", () => {
  it("knows the package of every program the updater needs", () => {
    const commands = [...UPDATER_HOST_COMMANDS.filter((command) => command !== "docker"), "openssl"];

    expect(packagesForCommands(commands)).toEqual(expect.arrayContaining(["jq", "openssl", "util-linux"]));
  });

  it("asks for a shared package once", () => {
    expect(packagesForCommands(["stat", "sort", "flock"])).toEqual(["coreutils", "util-linux"]);
    expect(packagesForCommands([])).toEqual([]);
  });

  it("does not invent a package", () => {
    expect(() => packagesForCommands(["docker"])).toThrow(expect.objectContaining({ code: "OSINARA_INSTALL_COMMAND_PACKAGE_UNKNOWN" }));
  });
});
