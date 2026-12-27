/**
 * Installation state record tests.
 *
 * Constructs covered:
 * - Round trip through the file for every state, and a whole record after a kill at any change.
 * - Forward only: phases, the identity and the fact of a webhook attempt never go back.
 * - A damaged, foreign or newer record stops the program instead of being guessed.
 */
import { chmodSync, statSync } from "node:fs";

import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { INSTALL_STATE_PATH } from "../host-layout.js";
import { createFakeServer, type FakeServer } from "./fake-server.test-support.js";
import { installationState, stateArbitrary } from "./installation.test-support.js";
import {
  readInstallationState,
  serializeInstallationState,
  updateInstallationState,
  writeInstallationState,
} from "./installation-state.js";

const PHASES = ["staged", "data-started", "done"] as const;
let server: FakeServer;

beforeEach(async () => {
  server = createFakeServer();
  await server.host.fs.mkdir(server.host.paths.baseDir);
});

afterEach(() => server.dispose());

function putState(value: unknown, mode = 0o600): void {
  server.put(INSTALL_STATE_PATH, typeof value === "string" ? value : JSON.stringify(value), mode);
}

describe("installation state file", () => {
  it("is absent until an installation is recorded", async () => {
    await expect(readInstallationState(server.host)).resolves.toBeNull();
  });

  it("returns exactly what was written, readable by root only", async () => {
    await fc.assert(fc.asyncProperty(stateArbitrary, async (state) => {
      const place = createFakeServer();
      try {
        await place.host.fs.mkdir(place.host.paths.baseDir);
        await writeInstallationState(place.host, state);
        expect(await readInstallationState(place.host)).toEqual(state);
        expect(statSync(place.path(INSTALL_STATE_PATH)).mode & 0o777).toBe(0o600);
      } finally {
        place.dispose();
      }
    }), { examples: [[installationState()], [installationState({ addressKind: "ip", hostname: "203.0.113.7" })]] });
  });

  it("holds either the old or the new record after a kill at any change", async () => {
    const previous = installationState({ phase: "staged" });
    const next = installationState({ phase: "data-started" });

    await server.killEverywhere({
      arrange: () => putState(previous),
      check: async () => expect(await readInstallationState(server.host)).toEqual(previous),
      operation: () => writeInstallationState(server.host, next),
    });
  });
});

describe("only forward", () => {
  it("accepts a change exactly when no proof of an unused installation is lost", async () => {
    await fc.assert(fc.asyncProperty(stateArbitrary, stateArbitrary, async (previous, change) => {
      const next = { ...change, installId: previous.installId, startedAt: previous.startedAt };
      const isAllowed = PHASES.indexOf(next.phase) >= PHASES.indexOf(previous.phase)
        && !(previous.webhookAttemptedAt !== null && next.webhookAttemptedAt === null);
      putState(previous);

      const outcome = await writeInstallationState(server.host, next).then(() => "written", (error: unknown) => error);

      if (isAllowed) expect(outcome).toBe("written");
      else expect(outcome).toMatchObject({ code: "OSINARA_INSTALL_STATE_REGRESSION" });
      expect(await readInstallationState(server.host)).toEqual(isAllowed ? next : previous);
    }));
  });

  it("never replaces the record of another installation", async () => {
    putState(installationState());

    await expect(writeInstallationState(server.host, installationState({
      installId: "0b7f3c0e-1c5a-4a51-8f0d-6a1f3f1f2a10",
    }))).rejects.toMatchObject({ code: "OSINARA_INSTALL_STATE_REGRESSION" });
  });

  it("changes only the named fields", async () => {
    putState(installationState());
    const lastError = { at: "2026-12-24T19:30:00.000Z", code: "OSINARA_INSTALL_PULL_FAILED", step: "images" };

    const updated = await updateInstallationState(server.host, { lastError });

    expect(updated).toEqual(installationState({ lastError }));
    await expect(readInstallationState(server.host)).resolves.toEqual(updated);
  });

  it("does not invent a record when it has disappeared", async () => {
    await expect(updateInstallationState(server.host, { phase: "done" })).rejects.toMatchObject({
      code: "OSINARA_INSTALL_STATE_INVALID",
    });
  });
});

describe("records that cannot be believed", () => {
  it("asks for a newer program when a newer one started the installation", async () => {
    putState({ ...installationState(), schemaVersion: 2, somethingNew: true });

    await expect(readInstallationState(server.host)).rejects.toMatchObject({
      code: "OSINARA_INSTALL_STATE_NEWER",
      hint: expect.stringContaining("последнюю версию"),
    });
  });

  it.each([
    ["cut in half", () => putState(serializeInstallationState(installationState()).toString("utf8").slice(0, 80))],
    ["empty", () => putState("")],
    ["with an unknown field", () => putState({ ...installationState(), token: "x" })],
    ["with an unknown phase", () => putState({ ...installationState(), phase: "almost" })],
    ["without the start time", () => putState({ ...installationState(), startedAt: undefined })],
    ["readable by others", () => {
      putState(installationState());
      chmodSync(server.path(INSTALL_STATE_PATH), 0o644);
    }],
  ])("refuses a file %s", async (_case, arrange) => {
    arrange();

    await expect(readInstallationState(server.host)).rejects.toMatchObject({
      code: "OSINARA_INSTALL_STATE_INVALID",
    });
  });
});
