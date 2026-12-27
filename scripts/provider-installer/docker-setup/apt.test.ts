/**
 * apt-get on a server that belongs to someone else.
 *
 * Constructs covered:
 * - A queue held by the system's own updates: visible waiting, the same command again, a limit.
 * - Other failures are not repeated; packages in the way are named by a dry run and never removed.
 * - The environment and options that keep apt from asking questions.
 * - The first boot: only where cloud-init exists, and its own failure does not stop the installation.
 */
import { describe, expect, it } from "vitest";

import { InstallerError } from "../errors.js";
import type { AptClient } from "./apt.js";
import { createAptClient } from "./apt.js";
import type { CommandInput } from "./setup-host.test-support.js";
import { commandFailure, createTestHost, createTestLog } from "./setup-host.test-support.js";

const LOCKED = commandFailure(
  "apt-get",
  "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 812 (unattended-upgr)\nE: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?",
);

function setup(
  answer: (input: CommandInput, call: number) => Buffer | Error,
  executables: readonly string[] = [],
): {
  readonly apt: AptClient;
  readonly calls: CommandInput[];
  readonly details: string[];
  readonly events: string[];
  readonly now: () => number;
} {
  const calls: CommandInput[] = [];
  const details: string[] = [];
  const host = createTestHost({ executables });
  const log = createTestLog();
  const apt = createAptClient({
    host,
    log,
    run: async (input) => {
      calls.push(input);
      const outcome = answer(input, calls.length);
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    step: { update: (detail) => details.push(detail) },
  });
  return { apt, calls, details, events: log.events, now: host.now };
}

const DONE = Buffer.alloc(0);

describe("apt client", () => {
  it("waits for the system's own updates and shows what it waits for", async () => {
    const { apt, calls, details, events } = setup((_, call) => (call <= 3 ? LOCKED : DONE));

    await apt.install(["jq"], "ставим jq");

    expect(calls).toHaveLength(4);
    expect(new Set(calls.map((call) => call.args.join(" "))).size).toBe(1);
    expect(details[0]).toBe("ставим jq");
    expect(details.filter((detail) => detail.includes("unattended-upgr"))).toHaveLength(3);
    // One wait is one event, however long it lasts.
    expect(events).toEqual(["APT_LOCK_WAIT"]);
  });

  it("stops waiting after ten minutes and names the program in the way", async () => {
    const { apt, now } = setup(() => LOCKED);

    await expect(apt.refreshLists("обновляем список программ")).rejects.toMatchObject({
      code: "OSINARA_APT_LOCKED", kind: "locked", message: expect.stringContaining("unattended-upgr"),
    });
    expect(now()).toBeGreaterThanOrEqual(10 * 60 * 1_000);
    expect(now()).toBeLessThan(12 * 60 * 1_000);
  });

  it("does not repeat a failure that waiting cannot cure", async () => {
    const { apt, calls, events } = setup(() => commandFailure("apt-get", "E: Unable to locate package jq"));

    await expect(apt.install(["jq"], "ставим jq")).rejects.toMatchObject({ code: "OSINARA_APT_PACKAGE_NOT_FOUND" });
    expect(calls).toHaveLength(1);
    expect(events).toEqual(["APT_COMMAND_FAILED"]);
  });

  it("names the packages in the way without removing them", async () => {
    const { apt, calls } = setup(({ args }) => (args.includes("--simulate")
      ? Buffer.from("Remv containerd [2.2.1-0ubuntu1]\nRemv runc [1.3.3]\nInst docker-ce (5:29.10.2)\n")
      : commandFailure("apt-get", "E: Packages need to be removed but remove is disabled.")));

    await expect(apt.download(["docker-ce"], "скачиваем Docker")).rejects.toMatchObject({
      code: "OSINARA_APT_PACKAGE_CONFLICT",
      hint: expect.stringContaining("apt-get remove containerd runc"),
      message: expect.stringContaining("containerd, runc"),
    });
    for (const { args } of calls) {
      expect(args.includes("--no-remove") || args.includes("--simulate")).toBe(true);
    }
  });

  it("explains a conflict even when apt can make no plan", async () => {
    const { apt, events } = setup(() => commandFailure("apt-get", "E: Unable to correct problems, you have held broken packages."));

    await expect(apt.install(["docker-ce"], "ставим Docker")).rejects.toMatchObject({ code: "OSINARA_APT_PACKAGE_CONFLICT" });
    expect(events).toContain("APT_CONFLICT_PLAN_FAILED");
  });

  it("passes a cancelled installation on as it is", async () => {
    const cancelled = new InstallerError("OSINARA_INSTALL_CANCELLED", "Установка остановлена");
    const { apt, calls } = setup(() => cancelled, ["/usr/bin/cloud-init"]);

    await expect(apt.waitForFirstBoot()).rejects.toBe(cancelled);
    await expect(apt.install(["jq"], "ставим jq")).rejects.toBe(cancelled);
    expect(calls).toHaveLength(2);
  });

  it("never lets apt or needrestart ask a question", async () => {
    const { apt, calls } = setup(() => DONE);

    await apt.refreshLists("");
    await apt.download(["jq"], "");
    await apt.install(["jq"], "");

    for (const { args, env } of calls) {
      expect(env).toMatchObject({ DEBIAN_FRONTEND: "noninteractive", LC_ALL: "C", NEEDRESTART_MODE: "l" });
      expect(env?.PATH).toContain("/usr/sbin");
      if (args.includes("install")) expect(args).toEqual(expect.arrayContaining(["-y", "--no-remove", "--no-upgrade"]));
    }
    expect(calls[1]?.args).toContain("--download-only");
    expect(calls[2]?.args).not.toContain("--download-only");
  });

  it("finishes an installation that was cut off, in the same queue", async () => {
    const busy = commandFailure("dpkg", "dpkg: error: dpkg frontend lock was locked by another process with pid 812", 2);
    const { apt, calls, events } = setup((_, call) => (call === 1 ? busy : DONE));

    await apt.finishInterrupted();

    expect(calls.map((call) => call.command)).toEqual(["dpkg", "dpkg"]);
    expect(calls[1]?.args).toEqual(expect.arrayContaining(["--configure", "-a"]));
    expect(events).toEqual(["APT_LOCK_WAIT"]);
  });

  it("waits for the first boot only where it exists, and accepts any end of it", async () => {
    const without = setup(() => DONE);
    await without.apt.waitForFirstBoot();
    expect(without.calls).toHaveLength(0);

    const failing = setup(() => commandFailure("cloud-init", "status: error", 1), ["/usr/bin/cloud-init"]);
    await failing.apt.waitForFirstBoot();
    expect(failing.calls.map((call) => [call.command, ...call.args])).toEqual([["cloud-init", "status", "--wait"]]);
    expect(failing.events).toEqual(["CLOUD_INIT_NOT_CLEAN"]);
  });
});
