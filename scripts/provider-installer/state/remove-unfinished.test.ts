/**
 * "Start over" tests.
 *
 * Constructs covered:
 * - Every proof: one doubt and nothing on the server changes.
 * - The order: Docker is empty before `/opt/osinara` leaves its place.
 * - A kill at any change is recognised by the next run and finished, whichever call it needs.
 * - What is kept on purpose: certificates, the person's proxy network, somebody's unit.
 * - `removeLeftoverFiles`: only for attempts that never started anything.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  BACKUPS_DIR,
  ENV_PATH,
  INSTALL_STATE_PATH,
  LAUNCHER_PATH,
} from "../host-layout.js";
import { classifyInstallation, type InstallationClassification } from "./classify-installation.js";
import { CERTIFICATE_VOLUME, EDGE_NETWORK } from "./docker-resources.js";
import { createFakeServer, PROJECT_LABEL, type FakeServer } from "./fake-server.test-support.js";
import { collectInstallationFacts } from "./installation-facts.js";
import { installationState } from "./installation.test-support.js";
import type { InstallationState } from "./installation-state.js";
import { removeLeftoverFiles, removeUnfinishedInstallation, type RemovalResult } from "./remove-unfinished.js";

const OUR_URL = "https://bot.example.com/v1/telegram";
const AFTER_START = "2026-12-24T22:00:00+03:00";
const attempted = { webhookAttemptedAt: "2026-12-24T19:20:00.000Z" };
let server: FakeServer;

beforeEach(() => {
  server = createFakeServer();
});

afterEach(() => server.dispose());

function putUnits(): void {
  server.putUnit("osinara-deploy.service", `[Service]\nExecStart=${LAUNCHER_PATH}\n`);
  server.putUnit("osinara-deploy.timer", "[Timer]\nUnit=osinara-deploy.service\n");
  server.timerEnabled = true;
}

/** An installation stopped after its last container was started. */
function arrange(state: Partial<InstallationState> = {}): void {
  server.containers = [];
  server.put(ENV_PATH, "POSTGRES_PASSWORD='p'\n");
  server.put(INSTALL_STATE_PATH, JSON.stringify(installationState(state)));
  putUnits();
  server.startEverything(AFTER_START);
  server.resourcesAtDiscard = null;
}

async function remove(keepCertificates = false): Promise<RemovalResult> {
  return await removeUnfinishedInstallation({
    findOwner: server.findOwner, host: server.host, keepCertificates, log: server.log, run: server.run,
    webhook: server.webhook,
  });
}

async function classify(): Promise<InstallationClassification> {
  return classifyInstallation(await collectInstallationFacts(server));
}

function leftOnServer(): string[] {
  return [
    ...[...server.containers, ...server.volumes, ...server.networks].map(({ name }) => name),
    ...readdirSync(server.host.paths.systemdDir),
    ...readdirSync(dirname(server.host.paths.baseDir)),
  ];
}

describe("removing an unfinished installation", () => {
  it("leaves a clean server, and Docker is empty before the files go", async () => {
    arrange(attempted);
    server.webhookUrl = OUR_URL;

    await expect(remove()).resolves.toEqual({ kept: [] });

    expect(leftOnServer()).toEqual([]);
    expect(server.resourcesAtDiscard).toEqual([]);
    expect(server.webhookUrl).toBe("");
    expect(server.timerEnabled).toBe(false);
    await expect(classify()).resolves.toEqual({ kind: "new" });
  });

  it("stops the update timer before it touches Docker", async () => {
    arrange();

    await remove();

    const changes = server.calls.filter((call) => /^systemctl|docker (?:stop|rm|volume rm|network rm)/u.test(call));
    expect(changes[0]).toBe("systemctl disable --now osinara-deploy.timer");
    expect(changes.findIndex((call) => call.startsWith("docker")))
      .toBe(changes.filter((call) => call.startsWith("systemctl")).length);
  });

  it("is recognised after a kill at any change and finished by the next run", async () => {
    const seen = new Set<string>();

    await server.killEverywhere({
      arrange: () => {
        arrange(attempted);
        server.webhookUrl = OUR_URL;
      },
      check: async () => {
        const classification = await classify();
        seen.add(classification.kind);
        if (classification.kind === "abandoned-files") await removeLeftoverFiles(server);
        else if (classification.kind !== "new") {
          expect(["removal-interrupted", "resume"]).toContain(classification.kind);
          await remove();
        }
        expect(leftOnServer()).toEqual([]);
        expect(server.webhookUrl).toBe("");
        await expect(classify()).resolves.toEqual({ kind: "new" });
      },
      operation: remove,
    });

    expect([...seen].sort()).toEqual(["abandoned-files", "removal-interrupted", "resume"]);
  });

  it("does not ask the database again once the assistant is gone", async () => {
    arrange();
    server.put("/opt/osinara/.install/removing", "{\"keepCertificates\":false}");
    server.containers = server.containers.filter(({ name }) => !name.includes("agent"));
    server.findOwnerResult = { cause: new Error("the volume is half removed"), kind: "unknown" };

    await remove();

    expect(server.findOwnerCalls).toBe(0);
    expect(leftOnServer()).toEqual([]);
  });
});

describe("what a start over keeps", () => {
  it("certificates, when the address stays", async () => {
    arrange();

    await expect(remove(true)).resolves.toEqual({ kept: [CERTIFICATE_VOLUME] });

    expect(server.volumes.map(({ name }) => name)).toEqual([CERTIFICATE_VOLUME]);
    await expect(classify()).resolves.toEqual({ kind: "new" });
  });

  it("certificates of an earlier attempt", async () => {
    arrange();
    server.volumes = server.volumes.map((volume) => volume.name === CERTIFICATE_VOLUME
      ? { ...volume, createdAt: "2026-12-20T10:00:00Z" }
      : volume);

    await expect(remove()).resolves.toEqual({ kept: [CERTIFICATE_VOLUME] });
  });

  it("the network the person's own proxy is attached to", async () => {
    arrange({ tlsMode: "external" });
    server.addContainer("nginx", { networks: [EDGE_NETWORK], project: "shop" });

    await expect(remove()).resolves.toEqual({ kept: [EDGE_NETWORK] });

    expect(server.containers.map(({ name }) => name)).toEqual(["shop-nginx-1"]);
    await expect(classify()).resolves.toEqual({ kind: "new" });
  });

  it("somebody's unit under our name", async () => {
    arrange();
    const unit = server.putUnit("osinara-deploy.service", "[Service]\nExecStart=/usr/local/bin/mine\n");

    await remove();

    expect(readFileSync(unit, "utf8")).toContain("/usr/local/bin/mine");
  });

  it("a webhook of another program that uses the same bot", async () => {
    arrange(attempted);
    server.webhookUrl = "https://other.example.com/hook";

    await remove();

    expect(server.webhookUrl).toBe("https://other.example.com/hook");
  });

  it("nothing of Telegram's when the bot token no longer works", async () => {
    arrange(attempted);
    server.webhookUrl = null;

    await remove();

    expect(leftOnServer()).toEqual([]);
    expect(server.calls).not.toContain("telegram deleteWebhook");
  });
});

describe("proofs before the first change", () => {
  const refusals: readonly (readonly [string, string, () => void])[] = [
    ["it is finished", "OSINARA_INSTALL_REMOVAL_FINISHED", () => arrange({ phase: "done" })],
    ["there is no record of it", "OSINARA_INSTALL_REMOVAL_UNRECORDED", () => {
      arrange();
      rmSync(server.path(INSTALL_STATE_PATH));
    }],
    ["it has already been updated", "OSINARA_INSTALL_REMOVAL_BACKUPS", () => {
      arrange();
      server.put(`${BACKUPS_DIR}/20261224T200000Z-to-v0.92.0/osinara.dump`, "");
    }],
    ["the running database knows an owner", "OSINARA_INSTALL_REMOVAL_OWNER_EXISTS", () => {
      arrange();
      server.database = "owned";
    }],
    ["the stopped database knows an owner", "OSINARA_INSTALL_REMOVAL_OWNER_EXISTS", () => {
      arrange();
      server.containers = [];
      server.findOwnerResult = { kind: "exists" };
    }],
    ["the assistant has already worked", "OSINARA_INSTALL_REMOVAL_IN_USE", () => {
      arrange();
      server.addSandboxContainer();
    }],
    ["other sites use the same Traefik", "OSINARA_INSTALL_REMOVAL_FOREIGN_FILES", () => {
      arrange();
      server.put("/opt/osinara/tls/dynamic/shop.yaml", "");
    }],
    ["a volume is older than the installation", "OSINARA_INSTALL_REMOVAL_FOREIGN_VOLUMES", () => {
      arrange();
      server.volumes[0] = { ...server.volumes[0]!, createdAt: "2026-12-24T18:59:59Z" };
    }],
    ["a volume was made by somebody else", "OSINARA_INSTALL_REMOVAL_FOREIGN_VOLUMES", () => {
      arrange();
      server.volumes[1] = { ...server.volumes[1]!, labels: { [PROJECT_LABEL]: "shop" } };
    }],
    ["the database is silent and a webhook was attempted", "OSINARA_INSTALL_REMOVAL_OWNER_UNKNOWN", () => {
      arrange(attempted);
      server.findOwnerResult = { cause: new Error("does not start"), kind: "unknown" };
    }],
    ["the database is silent and the webhook is ours", "OSINARA_INSTALL_REMOVAL_OWNER_UNKNOWN", () => {
      arrange();
      server.webhookUrl = OUR_URL;
      server.findOwnerResult = { cause: new Error("does not start"), kind: "unknown" };
    }],
  ];

  it.each(refusals)("refuses when %s", async (_case, code, prepare) => {
    prepare();
    server.revive();

    await expect(remove()).rejects.toMatchObject({ code, hint: expect.any(String) });

    expect(server.changeCount).toBe(0);
    expect(server.timerEnabled).toBe(true);
  });

  it("accepts a silent database when Telegram never knew this server", async () => {
    arrange();
    server.webhookUrl = "";
    server.findOwnerResult = { cause: new Error("the first start was cut off"), kind: "unknown" };

    await remove();

    expect(leftOnServer()).toEqual([]);
    expect(server.logEvents).toContain("OSINARA_INSTALL_REMOVAL_OWNER_UNKNOWN");
  });

  it("explains a volume Docker does not give away and finishes when it is free", async () => {
    arrange();
    server.addContainer("backup", { project: "shop", volumes: [server.volumes[5]!.name] });

    await expect(remove()).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringContaining("in use by shop-backup-1") }),
      code: "OSINARA_INSTALL_REMOVAL_INTERRUPTED",
    });
    await expect(classify()).resolves.toMatchObject({ kind: "removal-interrupted" });

    server.containers = [];
    await remove();
    expect(leftOnServer()).toEqual([]);
  });
});

describe("files of an attempt that started nothing", () => {
  function arrangeLeftovers(): void {
    server.put(join("/opt/.osinara-staging", ".env"), "X=1\n");
    putUnits();
  }

  it("go at once, with a kill at any change", async () => {
    await server.killEverywhere({
      arrange: arrangeLeftovers,
      check: async () => {
        const classification = await classify();
        if (classification.kind !== "new") await removeLeftoverFiles(server);
        expect(leftOnServer()).toEqual([]);
      },
      operation: () => removeLeftoverFiles(server),
    });
  });

  it.each([
    ["this installer recorded them", () => arrange({ phase: "staged" })],
    ["they were put there by hand", () => void server.put(ENV_PATH, "X=1\n")],
  ])("stay when %s", async (_case, prepare) => {
    prepare();
    server.revive();

    await expect(removeLeftoverFiles(server)).rejects.toMatchObject({ code: "OSINARA_INSTALL_LEFTOVERS_IN_USE" });

    expect(server.changeCount).toBe(0);
    expect(existsSync(join(server.host.paths.baseDir, ".env"))).toBe(true);
  });
});
