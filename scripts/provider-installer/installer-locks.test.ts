/**
 * Locks of `osinara install`.
 *
 * Constructs covered:
 * - Both locks are released on every way out, also when the program is stopped in the middle.
 * - A lock that cannot be released never hides why the work stopped, and is not silent after good work.
 * - A busy lock ends the program before it changes anything.
 */
import { describe, expect, it } from "vitest";

import { InstallerError } from "./errors.js";
import {
  codeOf, createInstallTest, failureOf, locksOf, putInstallation, snapshotServer, type InstallTest,
} from "./install/fake-docker.test-support.js";
import { releaseBundle } from "./install/install-context.test-support.js";
import { runInstaller, type InstallerLocks } from "./installer.js";
import { readInstallationState } from "./state/installation-state.js";

async function install(test: InstallTest, locks: InstallerLocks = test.locks): Promise<void> {
  await runInstaller(test.context, locks);
}

describe("locks", () => {
  const failing = (test: InstallTest, name: "deploy" | "install"): InstallerLocks => ({
    ...test.locks,
    [name]: async () => {
      await test.locks[name]();
      return async () => {
        test.docker.journal.push(`release ${name}`);
        throw new InstallerError("LOCK_RELEASE_FAILED", "замок не снялся");
      };
    },
  });

  it.each(["deploy", "install"] as const)("a %s lock that cannot be released does not hide the real error", async (name) => {
    const test = createInstallTest({ answers: ["over"] });
    await putInstallation(test, { phase: "data-started" });
    test.docker.startEverything();
    test.server.database = "owned";

    await expect(codeOf(install(test, failing(test, name)))).resolves.toBe("OSINARA_INSTALL_REMOVAL_OWNER_EXISTS");

    expect(locksOf(test)).toEqual(["lock install", "lock deploy", "release deploy", "release install"]);
  });

  it("a lock that cannot be released after good work is reported", async () => {
    const test = createInstallTest();
    await putInstallation(test, { phase: "done" });
    test.docker.startEverything();
    test.server.database = "owned";

    await expect(codeOf(install(test, failing(test, "install")))).resolves.toBe("LOCK_RELEASE_FAILED");
  });

  it("a running installation keeps the second one from looking at the server", async () => {
    const test = createInstallTest();
    const busy = async (): Promise<never> => { throw new InstallerError("OSINARA_INSTALL_LOCKED", "занято"); };

    await expect(codeOf(install(test, { ...test.locks, install: busy }))).resolves.toBe("OSINARA_INSTALL_LOCKED");

    expect(test.docker.journal).toEqual([]);
  });

  it("a running update stops a continued installation before it changes anything", async () => {
    const test = createInstallTest({ answers: ["continue"], bundle: releaseBundle("0.92.0") });
    await putInstallation(test, { phase: "data-started" });
    const before = snapshotServer(test);
    const busy = async (): Promise<never> => { throw new InstallerError("OSINARA_OPERATION_DEPLOY_IN_PROGRESS", "занято"); };

    await expect(codeOf(install(test, { ...test.locks, deploy: busy }))).resolves.toBe("OSINARA_OPERATION_DEPLOY_IN_PROGRESS");

    expect(snapshotServer(test)).toEqual(before);
    expect(locksOf(test)).toEqual(["lock install", "release install"]);
  });

  it("are released when the program is stopped in the middle of the work", async () => {
    const test: InstallTest = createInstallTest({ answers: ["continue"] });
    await putInstallation(test, { phase: "data-started" });
    test.docker.before = (line) => {
      if (!line.startsWith("docker run")) return;
      test.stop();
      throw new Error("killed by the signal");
    };

    const error = await failureOf(install(test));

    expect(error).toBe(test.context.signal.reason);

    expect(locksOf(test)).toEqual(["lock install", "lock deploy", "release deploy", "release install"]);
    await expect(readInstallationState(test.server.host)).resolves.toMatchObject({ lastError: null });
  });
});
