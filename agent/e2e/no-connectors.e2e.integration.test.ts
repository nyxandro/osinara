/**
 * The application with no connector installed (#596): the core composes, starts and answers on its own,
 * which is what cutting a connector out relies on.
 *
 * Constructs covered:
 * - The agent process starts with an empty installed list (`without-connectors.ts` replaces
 *   `connectors/installed.ts`) and reports `AGENT_CONNECTORS_LOADED` with nothing loaded or failed.
 * - A message in the owner's private chat is answered once, and the model sees none of the connectors'
 *   tools, skills or lines of its instructions.
 * - A connector's address is no address at all: the agent answers 404, not the 503 page of a connector
 *   that failed to load.
 *
 * The connectors are read in this test process, where the real list is installed: they are what the
 * application under test must not show.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CONNECTOR_DECLARATIONS } from "../connectors/declarations.js";
import { LOADED_CONNECTORS } from "../connectors/loaded-connectors.js";
import { database } from "../lib/database.js";
import { createE2eTables, dropE2eTables } from "./e2e-tables.js";
import {
  CHATS, deliveredTexts, diagnose, message, modelCalls, postUpdate, seedFamily, startAgent, stopAgent, waitUntil,
  type RunningAgent,
} from "./e2e-harness.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
if (enabled && !new URL(process.env.DATABASE_URL!).pathname.endsWith("_test")) throw new Error("AGENT_TEST_DATABASE_UNSAFE");

const UPDATE_BASE = 930_000_000;

let agent: RunningAgent;

(enabled ? describe : describe.skip)("The application without connectors", () => {
  beforeAll(async () => {
    await database().query("TRUNCATE users, families, operational_incidents CASCADE");
    await createE2eTables(database());
    await seedFamily();
    agent = await startAgent({ withoutConnectors: true });
  }, 90_000);
  afterAll(async () => {
    if (agent !== undefined) await stopAgent(agent);
    await dropE2eTables(database());
  });

  it("starts with nothing loaded and nothing failed", () => {
    const line = agent.output().split("\n").find((entry) => entry.includes('"code":"AGENT_CONNECTORS_LOADED"'));

    expect(line, agent.output().slice(-4000)).toBeDefined();
    expect(JSON.parse(line!)).toEqual({ code: "AGENT_CONNECTORS_LOADED", failed: [], loaded: [] });
  });

  it("answers the owner and shows the model nothing of a connector", async () => {
    const marker = "e2e-1-";
    await postUpdate(agent, { message: message({ chatId: CHATS.owner, messageId: 1, text: marker }), update_id: UPDATE_BASE + 1 });

    await waitUntil(async () => (await deliveredTexts()).some((item) => item.text === `reply-${marker}`), "reply")
      .catch(async (error: unknown) => {
        throw new Error(`${String(error)}\n${await diagnose(agent)}`);
      });
    const replies = (await deliveredTexts()).filter((item) => item.text === `reply-${marker}`);
    expect(replies.map((item) => item.chatId)).toEqual([CHATS.owner]);

    const calls = await modelCalls(marker);
    expect(calls.length).toBeGreaterThan(0);
    const tools = LOADED_CONNECTORS.flatMap(({ runtime }) => [
      ...(runtime.tools ?? []).map((tool) => tool.name),
      ...(runtime.dynamicTools?.names ?? []),
    ]);
    const skills = LOADED_CONNECTORS.flatMap((connector) => [
      ...connector.skills,
      ...(connector.runtime.serviceSkills ?? []).map((skill) => skill.name),
    ]);
    const lines = CONNECTOR_DECLARATIONS.flatMap((declaration) => Object.values(declaration.promptLines));
    for (const call of calls) {
      expect(call.tools.filter((name) => tools.includes(name))).toEqual([]);
      expect(skills.filter((name) => call.system.includes(name))).toEqual([]);
      expect(lines.filter((line) => call.system.includes(line))).toEqual([]);
      // Neither a connector's line nor the line of one that failed: the core speaks of no service.
      expect(call.system).not.toContain("temporarily unavailable");
    }
  }, 120_000);

  it("answers 404 at a connector's address", async () => {
    for (const declaration of CONNECTOR_DECLARATIONS) {
      for (const route of declaration.routePaths) {
        const response = await fetch(`http://127.0.0.1:${agent.port}${route.path}`, { method: route.method });
        await response.arrayBuffer();
        expect({ path: route.path, status: response.status }).toEqual({ path: route.path, status: 404 });
      }
    }
  });
});
