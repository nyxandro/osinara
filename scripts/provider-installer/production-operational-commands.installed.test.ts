/**
 * Operational command tests on an installed server.
 *
 * Constructs covered:
 * - `external` mode never touches the operator's proxy; `managed` keeps the bundled Traefik project.
 * - `doctor`: every check is performed and reported, with metadata that could be read; an unfinished
 *   installation is sent to its own command.
 * - A bare IP address is checked with the server's own certificate.
 * - `restart` tells Telegram our address again, unless the bot has another one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const files = vi.hoisted(() => new Map<string, { content: string; mode: number }>());
const CURRENT_RELEASE = "/opt/osinara/releases/v0.24.0";

vi.mock("./host-layout.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./host-layout.js")>(),
  resolveCurrentRelease: async () => ({
    composePath: `${CURRENT_RELEASE}/compose.production.yaml`,
    directory: CURRENT_RELEASE,
    manifestPath: `${CURRENT_RELEASE}/osinara-deployment.json`,
    releaseEnvPath: `${CURRENT_RELEASE}/release.env`,
  }),
}));
// The lock itself is covered in installation-lock.test.ts; here it only wraps the restart.
vi.mock("./installation-lock.js", () => ({
  withDeployLock: async <T>(_path: string, operation: () => Promise<T>) => await operation(),
}));
vi.mock("../model-config/schema.js", () => ({
  parseModelProviderConfigBytes: (bytes: Buffer) => {
    if (bytes.toString("utf8") !== "{}") throw new Error("invalid model config");
    return { agent: { models: { primary: { id: "test-model" } } }, provider: "deepseek" };
  },
}));
vi.mock("node:fs/promises", () => {
  const read = (path: string) => {
    const file = files.get(path);
    if (!file) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return file;
  };
  return {
    lstat: async (path: string) => {
      if (path === "/opt/osinara" && files.size > 0) return { isFile: () => false };
      return { gid: 0, isFile: () => true, isSymbolicLink: () => false, mode: 0o100000 | read(path).mode, uid: 0 };
    },
    readFile: async (path: string, encoding?: string) => {
      const { content } = read(path);
      return encoding === undefined ? Buffer.from(content, "utf8") : content;
    },
    readdir: async (path: string) => {
      const names = [...files.keys()].filter((name) => name.startsWith(`${path}/`));
      if (names.length === 0) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return names;
    },
    realpath: async (path: string) => path,
  };
});

import { TEST_CERTIFICATE } from "./address/certificate.test-support.js";
import type { PublicHealth, PublicHealthRequest } from "./address/https-proof.js";
import type { HostCommandRunner, InstallLog } from "./contracts.js";
import { createProductionOperationalCommands } from "./production-operational-commands.js";

const TLS_COMPOSE = "/opt/osinara/tls/compose.yaml";
const TLS_ENV = "/opt/osinara/tls/.env";
const STATE = "/opt/osinara/.install/state.json";
const NOW = new Date("2026-12-24T19:00:00Z");
const GIGABYTE = 1024 ** 3;
const HEALTHY: PublicHealth = { status: 200, tls: "trusted" };
const OUR_WEBHOOK = {
  has_custom_certificate: false,
  pending_update_count: 0,
  url: "https://bot.example.com/v1/telegram",
};

interface Server {
  readonly disk?: (path: string) => number;
  /** Compose arguments joined by spaces → what the command does. */
  readonly docker?: (args: string) => string;
  readonly health?: (request: PublicHealthRequest) => PublicHealth;
  readonly webhook?: Record<string, unknown>;
}

function installHost(hostname = "bot.example.com", mode = "managed"): void {
  files.clear();
  files.set("/opt/osinara/.env", {
    content: "TELEGRAM_BOT_TOKEN='123456:Abc_def-123'\nTELEGRAM_BOT_USERNAME='Osinara_Bot'\nTELEGRAM_WEBHOOK_SECRET_TOKEN='secret'\n",
    mode: 0o600,
  });
  files.set(`${CURRENT_RELEASE}/release.env`, { content: "", mode: 0o600 });
  files.set(`${CURRENT_RELEASE}/compose.production.yaml`, { content: "{}", mode: 0o644 });
  files.set(`${CURRENT_RELEASE}/osinara-deployment.json`, { content: JSON.stringify({ version: "0.24.0" }), mode: 0o644 });
  files.set("/opt/osinara/agent-model-providers.json", { content: "{}", mode: 0o644 });
  files.set(TLS_ENV, { content: `OSINARA_HOSTNAME=${hostname}\nOSINARA_TLS_MODE=${mode}\n`, mode: 0o600 });
  if (mode === "managed") files.set(TLS_COMPOSE, { content: "services: {}\n", mode: 0o644 });
}

function writeState(phase: string): void {
  files.set(STATE, {
    content: JSON.stringify({
      addressKind: "domain",
      cliVersion: "0.91.0",
      hostname: "bot.example.com",
      installId: "5f0e6a52-6f53-4f39-9d8e-0d7a7b2c1e11",
      lastError: { at: "2026-12-24T18:00:00.000Z", code: "OSINARA_INSTALL_ACME_PORT_CLOSED", step: "https" },
      phase,
      releaseVersion: "0.91.0",
      schemaVersion: 1,
      startedAt: "2026-12-24T17:00:00.000Z",
      tlsMode: "managed",
      webhookAttemptedAt: null,
    }),
    mode: 0o600,
  });
}

function dockerAnswer(args: string): string {
  if (args.endsWith("config --services")) return args.includes(TLS_COMPOSE) ? "traefik\n" : "agent\nmigrate\n";
  if (!args.endsWith("ps --all --format json")) return "";
  return args.includes(TLS_COMPOSE)
    ? JSON.stringify([{ ExitCode: 0, Health: "healthy", Service: "traefik", State: "running" }])
    : [
        { ExitCode: 0, Health: "healthy", Service: "agent", State: "running" },
        { ExitCode: 0, Health: "", Service: "migrate", State: "exited" },
      ].map((entry) => JSON.stringify(entry)).join("\n");
}

function start(server: Server = {}) {
  const commands: string[] = [];
  const logged: string[] = [];
  const requests: PublicHealthRequest[] = [];
  const telegramCalls: string[] = [];
  let now = NOW.getTime();
  let webhook: Record<string, unknown> = { ...OUR_WEBHOOK, ...server.webhook };
  const run: HostCommandRunner = async ({ args, command }) => {
    const line = args.join(" ");
    commands.push(`${command} ${line}`);
    return Buffer.from(command === "docker" ? server.docker?.(line) ?? dockerAnswer(line) : "");
  };
  const log: InstallLog = {
    path: "/var/log/osinara-install.log",
    redact: () => undefined,
    write: (event, details) => logged.push(`${event} ${String(details?.error ?? "")}`),
  };
  const operations = createProductionOperationalCommands({
    freeDiskBytes: async (path) => server.disk?.(path) ?? 40 * GIGABYTE,
    log,
    now: () => new Date(now),
    requestHealth: async (request) => {
      requests.push(request);
      return server.health?.(request) ?? HEALTHY;
    },
    run,
    sleep: async (milliseconds) => { now += milliseconds; },
    telegram: {
      fetch: async (url) => {
        const method = String(url).split("/").at(-1)!;
        telegramCalls.push(method);
        if (method === "setWebhook") webhook = { ...OUR_WEBHOOK };
        return Response.json({ ok: true, result: method === "getWebhookInfo" ? webhook : true });
      },
      timeoutMs: 1_000,
    },
  });
  return { commands, logged, operations, requests, telegramCalls };
}

interface Report {
  readonly checks: readonly { detail?: string; hint?: string; ok: boolean; title: string }[];
  readonly code: string;
}
const examine = async (server: Server = {}): Promise<Report> => await start(server).operations.doctor() as Report;
const failed = ({ checks }: Report) => checks.filter(({ ok }) => !ok);

beforeEach(() => {
  installHost();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const response = new Response("ok", { status: 200 });
    Object.defineProperty(response, "url", { value: String(url) });
    return response;
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("operational commands by TLS mode", () => {
  it("never runs Compose against the operator's proxy", async () => {
    installHost("bot.example.com", "external");
    const { commands, operations, requests } = start();
    await expect(operations.restart()).resolves.toMatchObject({ code: "OSINARA_RESTART_OK", tlsMode: "external" });
    await expect(operations.doctor()).resolves.toMatchObject({ code: "OSINARA_DOCTOR_OK" });
    await expect(operations.logs(20)).resolves.toMatchObject({ tls: null });
    expect(commands.filter((command) => command.includes(TLS_COMPOSE))).toEqual([]);
    expect(requests.every(({ connectTo }) => connectTo === undefined)).toBe(true);
  });

  it("recreates the bundled Traefik project after the application", async () => {
    const { commands, operations } = start();
    await expect(operations.restart()).resolves.toMatchObject({
      address: "https://bot.example.com", model: "test-model", tlsMode: "managed", version: "0.24.0",
    });
    const recreated = commands.filter((command) => command.includes(" up "));
    expect(recreated).toHaveLength(2);
    expect(recreated[0]).toContain(`${CURRENT_RELEASE}/compose.production.yaml`);
    expect(recreated[1]).toContain(TLS_COMPOSE);
  });

  it("rejects a tls/.env without a mode instead of guessing", async () => {
    files.set(TLS_ENV, { content: "OSINARA_HOSTNAME=bot.example.com\n", mode: 0o600 });
    const { commands, operations } = start();
    await expect(operations.status()).rejects.toMatchObject({ code: "OSINARA_OPERATION_TLS_ENV_INVALID" });
    expect(commands).toEqual([]);
  });

  it("trusts the server's own certificate for a bare IP address", async () => {
    installHost("8.8.4.4");
    files.set("/opt/osinara/tls/dynamic/osinara-ip-certificate.pem", { content: TEST_CERTIFICATE, mode: 0o644 });
    const { operations, requests } = start({
      webhook: { has_custom_certificate: true, url: "https://8.8.4.4/v1/telegram" },
    });
    await expect(operations.doctor()).resolves.toMatchObject({ code: "OSINARA_DOCTOR_OK" });
    expect(requests).toMatchObject([{ ca: TEST_CERTIFICATE, url: "https://8.8.4.4/v1/health" }]);
  });
});

describe("status", () => {
  it("reports an unhealthy installation as a result", async () => {
    await expect(start().operations.status()).resolves.toMatchObject({ code: "OSINARA_STATUS_OK", healthy: true });
    await expect(start({ health: () => ({ status: 502, tls: "trusted" }) }).operations.status())
      .resolves.toMatchObject({ code: "OSINARA_STATUS_UNHEALTHY", healthy: false, version: "0.24.0" });
  });
});

describe("doctor", () => {
  it("performs all checks on a healthy server", async () => {
    const report = await examine();
    expect(report).toMatchObject({ address: "https://bot.example.com", code: "OSINARA_DOCTOR_OK", version: "0.24.0" });
    expect(report.checks).toHaveLength(8);
    expect(failed(report)).toEqual([]);
  });

  it("goes on after a failed check and never sends the person back to doctor", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    const report = await examine({
      disk: () => 3 * GIGABYTE,
      docker: (args) => args.endsWith("ps --all --format json")
        ? JSON.stringify([{ ExitCode: 137, Health: "", Service: "agent", State: "exited" }])
        : dockerAnswer(args),
      health: () => ({ error: "ECONNREFUSED", tls: "none" }),
      webhook: { url: "https://elsewhere.example/hook" },
    });
    expect(report.code).toBe("OSINARA_DOCTOR_PROBLEMS");
    expect(report.checks).toHaveLength(8);
    expect(failed(report)).toHaveLength(6);
    for (const { detail, hint } of failed(report)) {
      expect(detail).toMatch(/[а-я]/u);
      expect(hint).toMatch(/[а-я]/u);
      expect(`${detail} ${hint}`).not.toContain("osinara doctor");
    }
    const services = report.checks.find(({ detail }) => detail?.includes("agent"));
    expect(services?.detail).toContain("migrate");
  });

  it("explains a Docker that does not answer once per project and checks the rest", async () => {
    const report = await examine({ docker: () => { throw new Error("Cannot connect to the Docker daemon"); } });
    expect(failed(report).map(({ hint }) => hint)).toEqual(Array(2).fill(expect.stringContaining("systemctl start docker")));
  });

  it("names every damaged file, reports what is still readable and skips what depends on them", async () => {
    files.delete(TLS_ENV);
    files.set("/opt/osinara/agent-model-providers.json", { content: "broken", mode: 0o644 });
    const { logged, operations } = start();
    const report = await operations.doctor() as Report;
    expect(report).toMatchObject({ version: "0.24.0" });
    expect(report).not.toHaveProperty("address");
    expect(report).not.toHaveProperty("model");
    expect(failed(report)).toHaveLength(3);
    expect(failed(report)[0]?.detail).toContain(TLS_ENV);
    expect(failed(report)[0]?.detail).toContain("модели");
    expect(logged.length).toBeGreaterThan(0);
  });

  it("gives the exact command for wrong permissions", async () => {
    files.set("/opt/osinara/.env", { ...files.get("/opt/osinara/.env")!, mode: 0o644 });
    const [problem] = failed(await examine());
    expect(problem?.hint).toContain("chmod 600 /opt/osinara/.env");
  });

  it("also watches the disk Docker keeps its images on", async () => {
    const report = await examine({
      disk: (path) => (path === "/mnt/docker" ? 2 : 40) * GIGABYTE,
      docker: (args) => args.startsWith("info ") ? "/mnt/docker\n" : dockerAnswer(args),
    });
    expect(failed(report)).toMatchObject([{ detail: expect.stringContaining("/mnt/docker") }]);
  });

  it("tells a closed port from Telegram's own report", async () => {
    const report = await examine({
      webhook: {
        last_error_date: NOW.getTime() / 1_000 - 30, last_error_message: "Connection timed out", pending_update_count: 4,
      },
    });
    expect(failed(report)).toMatchObject([{ detail: expect.stringContaining("443"), hint: expect.stringContaining("443") }]);
  });

  it("does not count a delivery trouble that is over", async () => {
    const recovered = { last_error_date: NOW.getTime() / 1_000 - 30, last_error_message: "Connection timed out" };
    expect(failed(await examine({ webhook: recovered }))).toEqual([]);
    const longAgo = { ...recovered, last_error_date: NOW.getTime() / 1_000 - 86_400, pending_update_count: 1 };
    expect(failed(await examine({ webhook: longAgo }))).toEqual([]);
  });

  it("does not call a server broken because it cannot see its own public address", async () => {
    const report = await examine({
      health: ({ connectTo }) => connectTo === undefined ? { error: "ETIMEDOUT", tls: "none" } : HEALTHY,
    });
    expect(report.code).toBe("OSINARA_DOCTOR_OK");
    const lostDomain = await examine({
      health: ({ connectTo }) => connectTo === undefined ? { error: "ENOTFOUND", tls: "none" } : HEALTHY,
    });
    expect(failed(lostDomain)).toMatchObject([{ detail: expect.stringContaining("DNS") }]);
  });

  it("finds the reason of a missing certificate in the log of Traefik", async () => {
    const refusal = JSON.stringify({
      domains: ["bot.example.com"],
      error: "acme: error: 400 :: urn:ietf:params:acme:error:caa :: CAA record for bot.example.com prevents issuance",
      message: "Error renewing ACME certificate: {bot.example.com []}",
      time: "2026-12-20T10:00:00Z",
    });
    const report = await examine({
      docker: (args) => args.includes(" logs ") ? refusal : dockerAnswer(args),
      health: () => ({ error: "CERT_HAS_EXPIRED", status: 200, tls: "untrusted" }),
    });
    expect(failed(report)).toMatchObject([{ hint: expect.stringContaining("letsencrypt.org") }]);
  });

  it.each(["staged", "data-started"])("sends an installation stopped at %s to the installation command", async (phase) => {
    writeState(phase);
    const { commands, operations } = start();
    const report = await operations.doctor() as Report;
    expect(report.code).toBe("OSINARA_DOCTOR_PROBLEMS");
    expect(report.checks).toMatchObject([{ hint: expect.stringContaining("install.sh"), ok: false }]);
    expect(report.checks[0]?.detail).toContain("OSINARA_INSTALL_ACME_PORT_CLOSED");
    await expect(operations.restart()).rejects.toMatchObject({ code: "OSINARA_INSTALL_UNFINISHED" });
    await expect(operations.status()).rejects.toMatchObject({ code: "OSINARA_INSTALL_UNFINISHED" });
    expect(commands).toEqual([]);
  });

  it("treats a finished installation and one that has been updated since as installed", async () => {
    writeState("done");
    expect((await examine()).code).toBe("OSINARA_DOCTOR_OK");
    writeState("data-started");
    files.set("/opt/osinara/backups/v0.92.0/postgres.dump", { content: "", mode: 0o600 });
    expect((await examine()).code).toBe("OSINARA_DOCTOR_OK");
  });

  it("says that there is nothing installed", async () => {
    files.clear();
    const report = await examine();
    expect(report.checks).toMatchObject([{ hint: expect.stringContaining("install.sh"), ok: false }]);
  });
});

describe("restart and Telegram", () => {
  it.each([
    ["is ours", OUR_WEBHOOK.url, ["getWebhookInfo", "setWebhook", "getWebhookInfo"]],
    ["was taken away", "", ["getWebhookInfo", "setWebhook", "getWebhookInfo"]],
  ])("when the address %s", async (_case, url, calls) => {
    const { operations, telegramCalls } = start({ webhook: { url } });
    await expect(operations.restart()).resolves.toMatchObject({ code: "OSINARA_RESTART_OK" });
    expect(telegramCalls).toEqual(calls);
  });

  it("does not take the bot from another server, and says how to get it back", async () => {
    const { operations, telegramCalls } = start({ webhook: { url: "https://new.example.com/v1/telegram" } });
    await expect(operations.restart()).rejects.toMatchObject({ code: "OSINARA_TELEGRAM_WEBHOOK_FOREIGN" });
    expect(telegramCalls).toEqual(["getWebhookInfo"]);
  });

  it("fails with the reason when the address does not come back", async () => {
    await expect(start({ health: () => ({ status: 502, tls: "trusted" }) }).operations.restart())
      .rejects.toMatchObject({ code: "OSINARA_INSTALL_HTTPS_UNHEALTHY" });
  });
});
