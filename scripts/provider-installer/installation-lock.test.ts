/**
 * Crash-safe initial installation lock tests.
 *
 * Constructs covered:
 * - `acquireInstallationLock`: stale-file reuse and live kernel exclusion.
 * - Lock metadata boundary: symlink and permissive-mode files are rejected.
 * - A lock program that cannot start: its own error stays in the cause, the person gets a next step.
 * - `acquireDeployLock`: operator commands wait out a running release instead of racing it.
 * - Ctrl+C for the whole terminal group keeps the lock; a holder that died is reported and never waited for.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { acquireDeployLock, acquireInstallationLock, withDeployLock } from "./installation-lock.js";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

const TEST_ROOT = `/tmp/osinara-install-lock-${process.pid}`;
const LOCK_PATH = join(TEST_ROOT, "install.lock");
const security = {
  gid: process.getgid?.() as number,
  uid: process.getuid?.() as number,
};

beforeEach(async () => {
  await mkdir(TEST_ROOT, { mode: 0o700 });
});

afterEach(async () => {
  await rm(TEST_ROOT, { force: true, recursive: true });
});

describe("initial installation kernel lock", () => {
  it("reuses a trusted stale lock file after the previous process has exited", async () => {
    await writeFile(LOCK_PATH, "999999999\n", { mode: 0o600 });

    const release = await acquireInstallationLock(LOCK_PATH, security);

    const competingLock = acquireInstallationLock(LOCK_PATH, security);
    await expect(competingLock).rejects.toMatchObject({
      code: "OSINARA_INSTALL_LOCKED",
      hint: expect.any(String),
    });
    await release();
    const secondRelease = await acquireInstallationLock(LOCK_PATH, security);
    await secondRelease();
  });

  it("rejects a lock file with permissive mode", async () => {
    await writeFile(LOCK_PATH, "999999999\n", { mode: 0o600 });
    await chmod(LOCK_PATH, 0o644);

    await expect(acquireInstallationLock(LOCK_PATH, security)).rejects.toMatchObject({
      code: "OSINARA_INSTALL_LOCK_UNTRUSTED",
    });
  });

  it("keeps the reason when the lock program does not start", async () => {
    const { spawn: realSpawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(spawn).mockImplementationOnce(() => realSpawn(join(TEST_ROOT, "no-flock"), []));

    await expect(acquireInstallationLock(LOCK_PATH, security)).rejects.toMatchObject({
      cause: { code: "ENOENT" },
      code: "OSINARA_INSTALL_LOCK_FAILED",
      hint: expect.stringContaining("util-linux"),
    });
    await (await acquireInstallationLock(LOCK_PATH, security))();
  });

  it("rejects a symbolic lock file", async () => {
    const target = join(TEST_ROOT, "target");
    await writeFile(target, "999999999\n", { mode: 0o600 });
    await symlink(target, LOCK_PATH);

    await expect(acquireInstallationLock(LOCK_PATH, security)).rejects.toMatchObject({
      code: "OSINARA_INSTALL_LOCK_UNTRUSTED",
    });
  });
});

describe("deployment lock shared with the release controller", () => {
  it("refuses an operator command when a release keeps the lock past the wait", async () => {
    const release = await acquireDeployLock(LOCK_PATH, security, 1);

    await expect(acquireDeployLock(LOCK_PATH, security, 1)).rejects.toMatchObject({
      code: "OSINARA_OPERATION_DEPLOY_IN_PROGRESS",
    });
    await release();
    const next = await acquireDeployLock(LOCK_PATH, security, 1);
    await next();
  });

  it("waits out a short hold such as the controller's idle minute tick", async () => {
    const tick = await acquireDeployLock(LOCK_PATH, security, 1);
    setTimeout(() => void tick(), 300);

    const command = await acquireDeployLock(LOCK_PATH, security, 5);

    await command();
  });

  it("holds the lock for exactly one operator action and reports the action's own failure", async () => {
    const result = await withDeployLock(LOCK_PATH, async () => {
      await expect(acquireDeployLock(LOCK_PATH, security, 1)).rejects.toMatchObject({
        code: "OSINARA_OPERATION_DEPLOY_IN_PROGRESS",
      });
      return "restarted";
    }, security, 1);

    expect(result).toBe("restarted");
    await expect(withDeployLock(LOCK_PATH, async () => {
      throw new Error("compose failed");
    }, security, 1)).rejects.toThrow("compose failed");
    const free = await acquireDeployLock(LOCK_PATH, security, 1);
    await free();
  });
});

describe("the process that holds the lock", () => {
  const holder = (): ChildProcess => vi.mocked(spawn).mock.results.at(-1)!.value as ChildProcess;
  const RELEASE_LIMIT_MS = 5_000;

  it("does not hear Ctrl+C: the lock stays until the program lets it go", async () => {
    // The terminal sends the signal to its whole group, so the holder has to live in another one.
    const program = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
      import { acquireInstallationLock } from ${JSON.stringify(new URL("./installation-lock.ts", import.meta.url).href)};
      process.on("SIGINT", () => process.stdout.write("interrupted "));
      const release = await acquireInstallationLock(process.argv[1], { gid: process.getgid(), uid: process.getuid() });
      process.stdin.once("data", () => void release().then(() => process.exit(0)));
      process.stdout.write("locked ");
    `, LOCK_PATH], { detached: true, stdio: ["pipe", "pipe", "inherit"] });
    try {
      let heard = "";
      program.stdout.on("data", (bytes: Buffer) => { heard += bytes.toString("utf8"); });
      await vi.waitFor(() => expect(heard).toContain("locked"), { interval: 20, timeout: 15_000 });

      process.kill(-program.pid!, "SIGINT");
      await vi.waitFor(() => expect(heard).toContain("interrupted"), { interval: 20, timeout: 5_000 });
      // Long enough for a holder that was hit by the signal to be gone.
      await new Promise((resolve) => setTimeout(resolve, 200));

      await expect(acquireInstallationLock(LOCK_PATH, security)).rejects.toMatchObject({ code: "OSINARA_INSTALL_LOCKED" });
      const ended = once(program, "exit");
      program.stdin.end("release\n");
      await expect(ended).resolves.toEqual([0, null]);
      await (await acquireInstallationLock(LOCK_PATH, security))();
    } finally {
      program.kill("SIGKILL");
    }
  }, 30_000);

  it("frees the lock when the program is killed and cannot release it", async () => {
    const program = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
      import { acquireInstallationLock } from ${JSON.stringify(new URL("./installation-lock.ts", import.meta.url).href)};
      await acquireInstallationLock(process.argv[1], { gid: process.getgid(), uid: process.getuid() });
      process.stdout.write("locked");
      setInterval(() => undefined, 1_000);
    `, LOCK_PATH], { detached: true, stdio: ["ignore", "pipe", "inherit"] });
    await once(program.stdout, "data");
    const ended = once(program, "exit");
    program.kill("SIGKILL");
    await ended;

    // The kernel closes the pipe at once, the holder needs a moment to notice.
    const release = await vi.waitFor(() => acquireInstallationLock(LOCK_PATH, security), { interval: 50, timeout: 5_000 });
    await release();
  }, 30_000);

  it.each([
    ["before the release", async (child: ChildProcess) => {
      const closed = once(child, "close");
      child.kill("SIGKILL");
      await closed;
    }],
    ["at the very moment of the release", (child: ChildProcess) => void child.kill("SIGKILL")],
  ])("that died %s is reported instead of waited for", async (_moment, kill) => {
    const release = await acquireInstallationLock(LOCK_PATH, security);
    await kill(holder());

    await expect(release()).rejects.toMatchObject({ code: "OSINARA_INSTALL_LOCK_RELEASE_FAILED" });
    await (await acquireInstallationLock(LOCK_PATH, security))();
  }, RELEASE_LIMIT_MS);

  it("that died does not hide the failure of the work itself", async () => {
    await expect(withDeployLock(LOCK_PATH, async () => {
      holder().kill("SIGKILL");
      throw new Error("compose failed");
    }, security, 1)).rejects.toThrow("compose failed");
  }, RELEASE_LIMIT_MS);
});
