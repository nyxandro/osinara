/**
 * Durable file change tests.
 *
 * Constructs covered:
 * - `replaceFile`: bytes reach the disk before the name does; a kill leaves the old or the new file.
 * - `ensureFile` / `ensureLink`: right content is left alone, wrong content, mode or type is replaced.
 * - `requireOwnDirectory`: a link is never followed into somebody's data.
 * - `explainFailure`: a full disk is named; a command's code gives way to words.
 */
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { InstallerError } from "../errors.js";
import { HostCommandError } from "../process-runner.js";
import { ensureFile, ensureLink, explainFailure, replaceFile, requireOwnDirectory } from "./durable-files.js";
import { createFakeServer, type FakeServer } from "./fake-server.test-support.js";

let server: FakeServer;
let path: string;

beforeEach(() => {
  server = createFakeServer();
  path = join(server.host.paths.systemdDir, "file.txt");
});

afterEach(() => server.dispose());

describe("replacing a file", () => {
  it("flushes the bytes before the rename and the directory after it", async () => {
    await replaceFile(server.host, path, Buffer.from("new"), 0o640);

    expect(server.fileEvents).toEqual([
      "write etc/systemd/system/file.txt.installing",
      "sync etc/systemd/system/file.txt.installing",
      "rename etc/systemd/system/file.txt.installing -> etc/systemd/system/file.txt",
      "sync etc/systemd/system",
    ]);
    expect(statSync(path).mode & 0o777).toBe(0o640);
  });

  it("keeps the old content whole when killed at any change, and succeeds on the next run", async () => {
    writeFileSync(path, "old");
    const replace = () => replaceFile(server.host, path, Buffer.from("new"), 0o600);

    await server.killEverywhere({
      arrange: () => writeFileSync(path, "old"),
      check: async () => {
        expect(readFileSync(path, "utf8")).toBe("old");
        await replace();
        expect(readFileSync(path, "utf8")).toBe("new");
      },
      operation: replace,
    });
  });
});

describe("making a file right", () => {
  it("does not write a file that is already right", async () => {
    await replaceFile(server.host, path, Buffer.from("same"), 0o600);
    server.revive();

    await ensureFile(server.host, path, Buffer.from("same"), 0o600);

    expect(server.changeCount).toBe(0);
  });

  it.each([
    ["emptied by a power loss", () => writeFileSync(path, "")],
    ["readable by everybody", () => chmodSync(path, 0o644)],
    ["replaced by a link", () => {
      renameSync(path, `${path}.other`);
      symlinkSync(`${path}.other`, path);
    }],
  ])("replaces a file %s", async (_case, damage) => {
    await replaceFile(server.host, path, Buffer.from("same"), 0o600);
    damage();

    await ensureFile(server.host, path, Buffer.from("same"), 0o600);

    expect(readFileSync(path, "utf8")).toBe("same");
    expect(lstatSync(path).isFile()).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("switches a link and leaves a right one alone", async () => {
    await ensureLink(server.host, path, "v0.90.0");
    await ensureLink(server.host, path, "v0.91.0");
    server.revive();
    await ensureLink(server.host, path, "v0.91.0");

    expect(readlinkSync(path)).toBe("v0.91.0");
    expect(server.changeCount).toBe(0);
  });
});

describe("trust and explanations", () => {
  it("refuses to treat a link to another place as the installer's directory", async () => {
    const elsewhere = join(dirname(server.host.paths.baseDir), "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, server.host.paths.baseDir);

    await expect(requireOwnDirectory(server.host, server.host.paths.baseDir)).rejects.toMatchObject({
      code: "OSINARA_INSTALL_DIRECTORY_UNTRUSTED",
    });
    await expect(requireOwnDirectory(server.host, elsewhere)).resolves.toBeUndefined();
  });

  it("names the reason a person can act on and keeps the original error for the log", () => {
    const full = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });

    const explained = explainFailure("OSINARA_X", "Не удалось записать", full);

    expect(explained).toMatchObject({ cause: full, code: "OSINARA_X" });
    expect(explained.explanation).toContain("закончилось место");
    expect(explained.hint).toContain("df -h");
  });

  it("puts words over a failed command and leaves an explained failure as it is", () => {
    const command = new HostCommandError("OSINARA_INSTALL_HOST_COMMAND_FAILED", "Команда docker завершилась с ошибкой (код 1)", {
      command: "docker", exitCode: 1, signal: null, stderr: "volume is in use", timedOut: false,
    });
    const known = new InstallerError("OSINARA_KNOWN", "Причина известна");

    const explained = explainFailure("OSINARA_X", "Не удалось удалить", command);

    expect(explained.code).toBe("OSINARA_X");
    expect((explained.cause as Error).message).toContain("volume is in use");
    expect(explainFailure("OSINARA_X", "Не удалось удалить", known)).toBe(known);
  });
});
