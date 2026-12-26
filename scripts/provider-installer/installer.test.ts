/**
 * `osinara install` as a whole, from whatever is on the server to the owner's link.
 *
 * Constructs covered:
 * - A clean server: questions, files, services, webhook, link; what is written and under which lock.
 * - An installed server, however it was installed, is never changed; without an owner it gets a link.
 * - An unfinished installation: continue, start over, leave; interrupted removal; the old installer's.
 * - Parts of an unknown Osinara are a refusal, also when they appear only after Docker has started.
 * - The release of the program: a newer one is put in place, an older one is not.
 * - The locks held meanwhile; their own failures are in `installer-locks.test.ts`.
 */
import { existsSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { createTestHost } from "./docker-setup/setup-host.test-support.js";
import type { InstallerError } from "./errors.js";
import {
  BACKUPS_DIR, CURRENT_LINK, ENV_PATH, INSTALL_STATE_DIR, INSTALL_STATE_PATH,
  RELEASES_DIR, REMOVAL_MARKER_PATH,
} from "./host-layout.js";
import { CANCELLED_CODE } from "./errors.js";
import { cancelled } from "./install/context.js";
import {
  codeOf, createInstallTest, failureOf, locksOf, OWNER_CODE, putInstallation, snapshotServer, type InstallTest,
} from "./install/fake-docker.test-support.js";
import {
  BOT_TOKEN, BOT_USERNAME, MODEL_KEY, PUBLIC_IPV4, releaseBundle, RELEASE_VERSION, type Answer,
} from "./install/install-context.test-support.js";
import { runInstaller } from "./installer.js";
import { CERTIFICATE_VOLUME, POSTGRES_VOLUME } from "./state/docker-resources.js";
import { PROJECT_LABEL } from "./state/fake-server.test-support.js";
import { readInstallationState, type InstallationState } from "./state/installation-state.js";

/** Token, provider, its key, no voice, no domain, "install". */
const NEW_ANSWERS: readonly Answer[] = [BOT_TOKEN, "openrouter", MODEL_KEY, "", "", "install"];
const WEBHOOK = "https://46-4-10-20.sslip.io/v1/telegram";
const INSTALLED_WEBHOOK = "https://bot.example.com/v1/telegram";
const FOREIGN_WEBHOOK = "https://second-server.example.org/v1/telegram";

async function install(test: InstallTest): Promise<void> {
  await runInstaller(test.context, test.locks);
}

/** Before the files are written the answers are lost, so the usual "it will continue" would be untrue. */
function expectNothingToContinue(error: unknown): void {
  expect(error).toMatchObject({ code: CANCELLED_CODE });
  expect((error as InstallerError).hint).not.toBe(cancelled().hint);
}

async function state({ server }: InstallTest): Promise<InstallationState | null> {
  return await readInstallationState(server.host);
}

const read = ({ server }: InstallTest, path: string): string => readFileSync(server.path(path), "utf8");
/** The person agrees to install Docker; only then its programs and its resources become visible. */
function withoutDocker(answers: readonly Answer[]): InstallTest {
  const executables: string[] = [];
  const test = createInstallTest({
    answers,
    // Package servers and the probes of the network get the same answer.
    fetch: async () => new Response("-----BEGIN PGP SIGNED MESSAGE-----\n-----END PGP SIGNATURE-----\n"),
    setupHost: createTestHost({ executables }),
  });
  test.server.dockerAnswers = false;
  test.server.dockerInstalled = false;
  test.docker.before = (line) => {
    if (line === "systemctl enable --now docker") executables.push("/usr/bin/docker", "/usr/bin/dockerd");
  };
  return test;
}


describe("a clean server", () => {
  it("is taken from the first question to a connected owner", async () => {
    const test = createInstallTest({ answers: NEW_ANSWERS });
    test.docker.ownerOpensLink = true;

    await install(test);

    expect(test.unusedAnswers()).toBe(0);
    expect(test.failures).toEqual([]);
    await expect(state(test)).resolves.toMatchObject({
      addressKind: "sslip", hostname: "46-4-10-20.sslip.io", lastError: null, phase: "done", releaseVersion: RELEASE_VERSION,
    });
    expect(test.telegramBot.webhookUrl).toBe(WEBHOOK);
    expect(test.server.timerEnabled).toBe(true);
    expect(test.shown.map(({ text }) => text)).toContain(`https://t.me/${BOT_USERNAME}?start=${OWNER_CODE}`);
    expect(test.shown.at(-2)?.kind).toBe("success");
  });

  it("gets its secrets only in .env, and the log knows every one of them", async () => {
    const test = createInstallTest({ answers: NEW_ANSWERS });
    test.docker.ownerOpensLink = true;

    await install(test);

    const environment = Object.fromEntries(read(test, ENV_PATH).trim().split("\n")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 2, -1)]));
    expect(environment).toMatchObject({
      MODEL_API_KEY: MODEL_KEY, OSINARA_SERVER_ADDRESSES: PUBLIC_IPV4, TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    });
    expect(environment).not.toHaveProperty("GROQ_API_KEY");
    expect(statSync(test.server.path(ENV_PATH)).mode & 0o777).toBe(0o600);
    expect(test.redacted).toEqual(expect.arrayContaining([
      BOT_TOKEN, MODEL_KEY, OWNER_CODE, environment.INVITATION_SIGNING_SECRET, environment.POSTGRES_PASSWORD,
      environment.SANDBOX_API_KEY_ENCRYPTION_KEY, environment.TELEGRAM_WEBHOOK_SECRET_TOKEN,
    ]));
  });

  it("changes Docker only under the deploy lock and waits for the owner without it", async () => {
    const test = createInstallTest({ answers: NEW_ANSWERS });
    test.docker.ownerOpensLink = true;

    await install(test);

    expect(locksOf(test)).toEqual(["lock install", "lock deploy", "release deploy", "release install"]);
    const { docker } = test;
    expect(docker.at(docker.changes[0]!)).toBeGreaterThan(docker.at("lock deploy"));
    expect(docker.at("telegram setWebhook")).toBeLessThan(docker.at("release deploy"));
    expect(docker.at("application run")).toBeGreaterThan(docker.at("release deploy"));
  });

  it("stays clean when the person leaves before the last answer, and no continuation is promised", async () => {
    const test = createInstallTest({ answers: [...NEW_ANSWERS.slice(0, -1), "exit"] });
    const before = snapshotServer(test);

    expectNothingToContinue(await failureOf(install(test)));

    expect(snapshotServer(test)).toEqual(before);
    expect(locksOf(test)).toEqual(["lock install", "release install"]);
  });

  it("does not promise a continuation when it is stopped in the middle of a question", async () => {
    const test: InstallTest = createInstallTest({ answers: [BOT_TOKEN, () => {
      test.stop();
      return "openrouter";
    }] });

    expectNothingToContinue(await failureOf(install(test)));

    expect(existsSync(test.server.host.paths.baseDir)).toBe(false);
  });

  it("does not promise a continuation when it stops before the first question", async () => {
    const test = createInstallTest({
      answers: ["stop"],
      publicIpv4Sources: ["one", "two"].map((id) => ({ id, observe: async () => { throw new Error("no answer"); } })),
    });

    const error = await failureOf(install(test));

    expect(existsSync(test.server.host.paths.baseDir)).toBe(false);
    expectNothingToContinue(error);
  });

  it("does not promise a continuation when Docker is declined", async () => {
    const test = withoutDocker(["no"]);

    const error = await failureOf(install(test));

    expect(test.docker.changes).toEqual([]);
    expectNothingToContinue(error);
  });

  it("without Docker gets it first and then everything else", async () => {
    const test = withoutDocker(["yes", ...NEW_ANSWERS]);
    test.docker.ownerOpensLink = true;

    await install(test);

    expect(test.unusedAnswers()).toBe(0);
    await expect(state(test)).resolves.toMatchObject({ phase: "done" });
  });

  it("promises a continuation once the answers are on the disk", async () => {
    const test = createInstallTest({ answers: [...NEW_ANSWERS, "stop"] });
    test.docker.before = (line) => {
      if (line.startsWith("docker run")) throw new Error("broken");
    };

    const error = await failureOf(install(test));

    expect(error).toMatchObject({ code: CANCELLED_CODE, hint: cancelled().hint });
    await expect(state(test)).resolves.toMatchObject({ lastError: { step: "updater" }, phase: "staged" });
    expect(locksOf(test)).toEqual(["lock install", "lock deploy", "release deploy", "release install"]);
  });
});

describe("an installed server", () => {
  const INSTALLED: readonly (readonly [string, (test: InstallTest) => Promise<void> | void])[] = [
    ["by this program", async (test) => void await putInstallation(test, { phase: "done" })],
    ["by hand or by an older program", async (test) => {
      await putInstallation(test);
      rmSync(test.server.path(INSTALL_STATE_DIR), { recursive: true });
    }],
    ["and updated since, whatever its record says", async (test) => {
      await putInstallation(test, { phase: "data-started" });
      test.server.put(`${BACKUPS_DIR}/v0.90.0/database.dump`, "dump");
    }],
  ];

  it.each(INSTALLED)("%s is not changed and asks nothing", async (_how, arrange) => {
    // A newer program must not move it either: updates belong to the release controller.
    const test = createInstallTest({ bundle: releaseBundle("0.92.0") });
    await arrange(test);
    test.docker.startEverything();
    test.server.database = "owned";
    test.telegramBot.webhookUrl = INSTALLED_WEBHOOK;
    const before = snapshotServer(test);

    await install(test);

    expect(snapshotServer(test)).toEqual(before);
    expect(test.docker.changes).toEqual([]);
    expect(test.asked).toEqual([]);
    expect(locksOf(test)).toEqual(["lock install", "release install"]);
  });

  it.each(INSTALLED)("%s gets the missing owner's link and nothing else", async (_how, arrange) => {
    const test = createInstallTest();
    await arrange(test);
    test.docker.startEverything();
    test.docker.ownerOpensLink = true;
    const before = snapshotServer(test);

    await install(test);

    expect(snapshotServer(test)).toEqual(before);
    expect(test.docker.changes).toEqual([expect.stringMatching(/^application run .*create-bootstrap-code/u)]);
    expect(test.shown.map(({ text }) => text)).toContain(`https://t.me/${BOT_USERNAME}?start=${OWNER_CODE}`);
  });

  it.each([
    ["yes", INSTALLED_WEBHOOK],
    ["no", FOREIGN_WEBHOOK],
  ])("whose bot answers elsewhere takes it back only when told to: %s", async (answer, expected) => {
    const test = createInstallTest({ answers: [answer] });
    await putInstallation(test, { phase: "done" });
    test.docker.startEverything();
    test.server.database = "owned";
    test.telegramBot.webhookUrl = FOREIGN_WEBHOOK;

    await install(test);

    expect(test.telegramBot.webhookUrl).toBe(expected);
    expect(test.docker.changes.filter((line) => !line.startsWith("telegram "))).toEqual([]);
  });

  it("set up by hand is never asked about its bot", async () => {
    const test = createInstallTest();
    await putInstallation(test);
    rmSync(test.server.path(INSTALL_STATE_DIR), { recursive: true });
    test.docker.startEverything();
    test.server.database = "owned";
    test.telegramBot.webhookUrl = FOREIGN_WEBHOOK;

    await install(test);

    expect(test.asked).toEqual([]);
    expect(test.telegramBot.webhookUrl).toBe(FOREIGN_WEBHOOK);
  });

  it("with a stopped database is left stopped", async () => {
    const test = createInstallTest();
    await putInstallation(test, { phase: "done" });
    test.docker.startEverything();
    test.docker.setState("postgres", "exited");
    const before = snapshotServer(test);

    await install(test);

    expect(snapshotServer(test)).toEqual(before);
    expect(test.docker.changes).toEqual([]);
  });

  it("keeps the secrets of its .env out of the log before Docker reads the file", async () => {
    const test = createInstallTest();
    await putInstallation(test, { phase: "done" });
    test.docker.startEverything();
    test.server.database = "owned";
    let known: string[] | undefined;
    test.docker.before = () => { known ??= [...test.redacted]; };

    await install(test);

    expect(known).toEqual(expect.arrayContaining([BOT_TOKEN, MODEL_KEY]));
  });
});

describe("an unfinished installation", () => {
  it("is left as it is when the person only looks", async () => {
    const test = createInstallTest({ answers: ["exit"] });
    await putInstallation(test, { phase: "data-started" });
    test.docker.startEverything();
    const before = snapshotServer(test);

    await expect(codeOf(install(test))).resolves.toBe(CANCELLED_CODE);

    expect(snapshotServer(test)).toEqual(before);
    expect(test.docker.changes).toEqual([]);
    expect(locksOf(test)).toEqual(["lock install", "release install"]);
  });

  it.each(["staged", "data-started"] as const)("continues from %s with the saved answers and secrets", async (phase) => {
    const test = createInstallTest({ answers: ["continue"] });
    const { installId } = await putInstallation(test, { phase });
    const environment = read(test, ENV_PATH);
    test.docker.ownerOpensLink = true;

    await install(test);

    expect(test.asked).toHaveLength(1);
    expect(read(test, ENV_PATH)).toBe(environment);
    await expect(state(test)).resolves.toMatchObject({ installId, phase: "done" });
  });

  it("does not take the bot away from the server it has moved to", async () => {
    const test = createInstallTest({ answers: ["continue", "no"] });
    await putInstallation(test, { phase: "staged" });
    test.telegramBot.webhookUrl = FOREIGN_WEBHOOK;

    await expect(install(test)).rejects.toMatchObject({ code: CANCELLED_CODE });

    expect(test.telegramBot.webhookUrl).toBe(FOREIGN_WEBHOOK);
    expect(test.docker.changes).toEqual([]);
    await expect(state(test)).resolves.toMatchObject({ phase: "staged" });
  });

  it("can be started over even when its .env has lost the bot token", async () => {
    const test = createInstallTest({ answers: ["over", ...NEW_ANSWERS] });
    await putInstallation(test, { phase: "staged" });
    test.server.put(ENV_PATH, read(test, ENV_PATH).replace(/^TELEGRAM_BOT_TOKEN=.*\n/mu, ""));
    test.docker.ownerOpensLink = true;

    await install(test);

    expect(read(test, ENV_PATH)).toContain(BOT_TOKEN);
    await expect(state(test)).resolves.toMatchObject({ phase: "done" });
  });

  it("starts over: everything unfinished goes, issued certificates stay, the questions come again", async () => {
    const test = createInstallTest({ answers: ["over", ...NEW_ANSWERS], newInstallId: () => "0b9f6f0e-3c1f-4f0c-8a53-6e1c1b8f2d10" });
    await putInstallation(test, { hostname: "old.example.com", phase: "data-started" });
    const environment = read(test, ENV_PATH);
    test.docker.startEverything();
    test.docker.ownerOpensLink = true;

    await install(test);

    const { docker } = test;
    expect(test.server.resourcesAtDiscard).toEqual([CERTIFICATE_VOLUME]);
    expect(docker.at(`docker volume rm ${POSTGRES_VOLUME}`)).toBeGreaterThan(docker.at("lock deploy"));
    expect(docker.at(`docker volume rm ${POSTGRES_VOLUME}`)).toBeLessThan(docker.at("release deploy"));
    expect(read(test, ENV_PATH)).not.toBe(environment);
    expect(test.unusedAnswers()).toBe(0);
    await expect(state(test)).resolves.toMatchObject({
      hostname: "46-4-10-20.sslip.io", installId: "0b9f6f0e-3c1f-4f0c-8a53-6e1c1b8f2d10", phase: "done",
    });
  });

  it("is not removed once somebody owns the assistant", async () => {
    const test = createInstallTest({ answers: ["over"] });
    await putInstallation(test, { phase: "data-started" });
    test.docker.startEverything();
    test.server.database = "owned";
    const before = snapshotServer(test);

    await expect(codeOf(install(test))).resolves.toBe("OSINARA_INSTALL_REMOVAL_OWNER_EXISTS");

    expect(snapshotServer(test)).toEqual(before);
    expect(locksOf(test)).toEqual(["lock install", "lock deploy", "release deploy", "release install"]);
  });

  it("starts over although Telegram no longer accepts the old token", async () => {
    const test = createInstallTest({ answers: ["over", ...NEW_ANSWERS] });
    await putInstallation(test, { phase: "data-started", webhookAttemptedAt: "2026-12-24T19:20:00.000Z" });
    test.docker.startEverything();
    test.docker.ownerOpensLink = true;
    test.telegramBot.refusal = { description: "Unauthorized", status: 401 };
    test.docker.before = (line) => {
      if (line.startsWith("docker volume rm")) test.telegramBot.refusal = null;
    };

    await install(test);

    await expect(state(test)).resolves.toMatchObject({ phase: "done" });
  });

  it("finishes a removal that was cut short without asking about it again", async () => {
    const test = createInstallTest({ answers: NEW_ANSWERS });
    await putInstallation(test, { hostname: "old.example.com", phase: "data-started" });
    test.server.put(REMOVAL_MARKER_PATH, JSON.stringify({ keepCertificates: true }));
    test.docker.ownerOpensLink = true;

    await install(test);

    expect(test.unusedAnswers()).toBe(0);
    await expect(state(test)).resolves.toMatchObject({ hostname: "46-4-10-20.sslip.io", phase: "done" });
  });

  it("moves to the newer release of the program", async () => {
    const test = createInstallTest({ answers: ["continue"], bundle: releaseBundle("0.92.0") });
    await putInstallation(test, { phase: "data-started" });
    const environment = read(test, ENV_PATH);
    test.docker.ownerOpensLink = true;

    await install(test);

    await expect(state(test)).resolves.toMatchObject({ cliVersion: "0.92.0", phase: "done", releaseVersion: "0.92.0" });
    expect(readlinkSync(test.server.path(CURRENT_LINK))).toBe(test.server.path(`${RELEASES_DIR}/v0.92.0`));
    expect(read(test, ENV_PATH)).toBe(environment);
    const files = new Set(test.docker.composeCalls.filter(({ project }) => project === "application").map(({ file }) => file));
    expect([...files]).toEqual([expect.stringContaining("/releases/v0.92.0/")]);
  });

  it("never moves back to an older release", async () => {
    const test = createInstallTest({ answers: ["continue"], bundle: releaseBundle("0.90.0") });
    await putInstallation(test, { phase: "data-started" });
    test.docker.ownerOpensLink = true;

    await install(test);

    await expect(state(test)).resolves.toMatchObject({ phase: "done", releaseVersion: RELEASE_VERSION });
    expect(readdirSync(test.server.path(RELEASES_DIR))).toEqual([`v${RELEASE_VERSION}`]);
    expect(readlinkSync(test.server.path(CURRENT_LINK))).toBe(test.server.path(`${RELEASES_DIR}/v${RELEASE_VERSION}`));
  });
});

describe("parts of an unknown Osinara", () => {
  const foreignVolume = { createdAt: "2026-01-01T00:00:00Z", labels: { [PROJECT_LABEL]: "osinara-production" }, name: POSTGRES_VOLUME };

  it("stop the installation before the first question", async () => {
    const test = createInstallTest();
    test.server.volumes = [foreignVolume];
    const before = snapshotServer(test);

    const error = await failureOf(install(test));

    expect(error).toMatchObject({ code: "OSINARA_INSTALL_FOREIGN_RESOURCES" });
    expect((error as Error).message).toContain(POSTGRES_VOLUME);
    expect(snapshotServer(test)).toEqual(before);
    expect(test.asked).toEqual([]);
    expect(locksOf(test)).toEqual(["lock install", "release install"]);
  });

  it("are found in a Docker that has only just been installed", async () => {
    const test = withoutDocker(["yes"]);
    test.server.volumes = [foreignVolume];

    await expect(codeOf(install(test))).resolves.toBe("OSINARA_INSTALL_FOREIGN_RESOURCES");

    expect(test.server.volumes).toEqual([foreignVolume]);
    expect(existsSync(test.server.host.paths.baseDir)).toBe(false);
  });

  it("are found behind a Docker that had to be started first", async () => {
    const test = createInstallTest({ answers: ["yes"] });
    test.server.dockerAnswers = false;
    test.server.volumes = [foreignVolume];

    await expect(codeOf(install(test))).resolves.toBe("OSINARA_INSTALL_FOREIGN_RESOURCES");

    expect(test.server.volumes).toEqual([foreignVolume]);
    expect(test.unusedAnswers()).toBe(0);
  });
});
