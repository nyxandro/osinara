/**
 * A connector's tools in the core's surfaces (#596).
 *
 * Constructs covered:
 * - A static tool shows by its zones: the owner's only in the owner's private chat, a member's in every
 *   member's private chat and the owner's, a family group's only there; a tool without `scenario` is absent
 *   from a scheduled run, and from a child the run delegated to; a delegated child sees a tool in full, its
 *   reading actions alone, or nothing.
 * - A tool shown only with a live link appears while the link is there and leaves the next step after it
 *   goes; a failed live check, or a caller the database could not confirm, leaves no tool of the connector
 *   and is logged, and the turn goes on; an external group's scenario
 *   gets it under the scenario's execution check; a child gets its reading actions alone.
 * - A guest's catalog names the connector's tools, and a tool the owner turned off for the guest is absent.
 * - A private question gets only the reading view of a tool that allows one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FIXTURE_CONNECTOR } from "../../connectors/test-support/fixture/connector.js";

vi.mock("../../connectors/installed.js", () => ({ INSTALLED_CONNECTORS: [FIXTURE_CONNECTOR] }));

const loadCurrentExternalGroupCapabilities = vi.hoisted(() => vi.fn());
const loadGuestAccessPolicy = vi.hoisted(() => vi.fn());
const loadGroupSkillAllowlist = vi.hoisted(() => vi.fn());
vi.mock("../guests/guest-repository.js", () => ({ loadGuestAccessPolicy }));
vi.mock("../acquaintance/acquaintance-repository.js", () => ({ acquaintanceRepository: { load: vi.fn(async () => null) } }));
vi.mock("../group-skills/group-skill-repository.js", () => ({ groupSkillPolicyRepository: { loadGroupSkillAllowlist } }));
vi.mock("../group-connection/group-connection-repository.js", async (importOriginal) => ({
  ...await importOriginal<object>(),
  isGroupIdDisconnected: vi.fn(async () => false),
}));
vi.mock("./external-group-live-policy.js", () => ({
  authorizeCurrentExternalGroupCapability: vi.fn(),
  loadCurrentExternalGroupCapabilities,
}));

const { buildModeToolSurface, buildSubagentToolSurface } = await import("./mode-tool-surface.js");
const { resolveToolSurface } = await import("../../tools/capabilities.js");
const { guestToolCatalog } = await import("../guests/guest-tool-surface.js");
const { load, setFixtureLinkedGroup } = await import("../../connectors/test-support/fixture/runtime.js");
const { connectorDynamicTools } = await import("./connector-dynamic-tools.js");
const { FIXTURE_DECLARATION } = await import("../../connectors/test-support/fixture/connector.js");

const FAMILY = "00000000-0000-4000-8000-000000000001";
const GROUP = "00000000-0000-4000-8000-000000000003";

const PRIVATE = {
  familyId: FAMILY, memoryScopes: ["personal", "family"], role: "member",
  telegramActorId: "101", telegramActorKind: "telegram_user", telegramChatId: "101", telegramChatType: "private", telegramUserId: "101",
};
const EXTERNAL = {
  familyId: FAMILY, groupId: GROUP, groupType: "external", memoryScopes: ["group"], role: "external",
  telegramActorId: "101", telegramActorKind: "telegram_user", telegramChatId: "-100", telegramChatType: "supergroup", telegramUserId: "101",
  toolAllowlist: [],
};

function resolve(attributes: Record<string, unknown>, channelKind = "telegram", initiator: Record<string, unknown> | null = null) {
  const context = (values: Record<string, unknown>) => ({ attributes: values, authenticator: "telegram", principalId: "00000000-0000-4000-8000-000000000002", principalType: "user" });
  return resolveToolSurface({
    channel: { kind: channelKind },
    messages: [],
    session: { auth: { current: context(attributes), initiator: initiator === null ? null : context(initiator) }, id: "session-1" },
  } as never);
}

const LOADED_FIXTURE = { declaration: FIXTURE_DECLARATION, folder: "agent/connectors/test-support/fixture", runtime: load(), skills: [] };
setFixtureLinkedGroup("linked");
const LINKED_TOOL = (await load().dynamicTools!.build({ groupId: "linked", zone: "external" } as never))[0]!;

function names(surface: Readonly<Record<string, unknown>>): string[] {
  return Object.keys(surface).filter((name) => name.startsWith("fixture_")).sort();
}

function actionsOf(tool: unknown): unknown {
  const schema = (tool as { inputSchema: { shape?: Record<string, { options?: unknown }> } }).inputSchema;
  return schema.shape?.action?.options;
}

beforeEach(() => {
  setFixtureLinkedGroup(null);
  loadCurrentExternalGroupCapabilities.mockResolvedValue(new Set());
  loadGuestAccessPolicy.mockResolvedValue(null);
  loadGroupSkillAllowlist.mockResolvedValue(new Set());
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("static connector tools", () => {
  it("show by their zones", () => {
    expect(names(buildModeToolSurface({ environment: "private", owner: true }))).toEqual(["fixture_live", "fixture_member", "fixture_owner"]);
    expect(names(buildModeToolSurface({ environment: "private", owner: false }))).toEqual(["fixture_live", "fixture_member"]);
    expect(names(buildModeToolSurface({ environment: "family" }))).toEqual(["fixture_family"]);
    expect(names(buildModeToolSurface({ capabilities: new Set(), environment: "external" }))).toEqual([]);
  });

  it("leave a scheduled run when they are not for scenarios", () => {
    expect(names(buildModeToolSurface({ environment: "private", owner: true, scheduledRun: true }))).toEqual(["fixture_member"]);
    expect(names(buildModeToolSurface({ environment: "family", scheduledRun: true }))).toEqual(["fixture_family"]);
  });

  it("give a delegated child the whole tool, its reading actions or nothing", () => {
    const owner = buildSubagentToolSurface({ environment: "private", owner: true });
    expect(names(owner)).toEqual(["fixture_live", "fixture_member"]);
    expect(actionsOf(owner.fixture_member)).toEqual(["read"]);
    expect(names(buildSubagentToolSurface({ environment: "family" }))).toEqual(["fixture_family"]);
  });

  it("give a child of a scheduled run no tool that is not for scenarios", () => {
    expect(names(buildSubagentToolSurface({ environment: "private", owner: true, scheduledRun: true }))).toEqual(["fixture_member"]);
  });

  it("are named in a guest's catalog, and a tool turned off for the guest is absent", async () => {
    expect(guestToolCatalog()).toEqual(expect.arrayContaining(["fixture_linked", "fixture_live", "fixture_member"]));
    expect(guestToolCatalog()).not.toContain("fixture_owner");
    loadGuestAccessPolicy.mockResolvedValue({ active: true, disabledSkills: new Set(), disabledTools: new Set(["fixture_member"]), grantedSkills: new Set() });
    expect(names(await resolve(PRIVATE))).toEqual(["fixture_live"]);
  });
});

describe("tools shown with a live link", () => {
  it("appear while the group is linked and leave the next step after the link goes", async () => {
    expect(names(await resolve(EXTERNAL))).toEqual([]);
    setFixtureLinkedGroup(GROUP);
    expect(names(await resolve(EXTERNAL))).toEqual(["fixture_linked"]);
    setFixtureLinkedGroup(null);
    expect(names(await resolve(EXTERNAL))).toEqual([]);
  });

  it("leave no tool of the connector when the live check fails, and log it", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    setFixtureLinkedGroup(new Error("portal down"));
    expect(names(await resolve(EXTERNAL))).toEqual([]);
    const logged = error.mock.calls.map((call) => JSON.parse(String(call[0])));
    expect(logged).toEqual(expect.arrayContaining([expect.objectContaining({ code: "AGENT_CONNECTOR_TOOLS_FAILED", connector: "fixture" })]));
  });

  it("keep every tool of the owner when guest limits cannot be read: the owner's chat reads none", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    loadGuestAccessPolicy.mockClear().mockRejectedValue(new Error("database unavailable"));

    const surface = await resolve({ ...PRIVATE, role: "owner" });
    expect(surface).toHaveProperty("remember");
    expect(names(surface)).toEqual(["fixture_live", "fixture_member", "fixture_owner"]);
    expect(loadGuestAccessPolicy).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("leave the step without connector tools, not fail the turn, when the caller cannot be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    loadGuestAccessPolicy.mockRejectedValue(new Error("database unavailable"));

    // Another person's private chat: nothing proves it is not a guest's, so this step shows no tool at all.
    expect(names(await resolve(PRIVATE))).toEqual([]);
    const logged = error.mock.calls.map((call) => JSON.parse(String(call[0])));
    expect(logged).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "AGENT_CONNECTOR_TOOLS_FAILED", connector: "fixture", errorMessage: "database unavailable" }),
    ]));
  });

  it("run in an external group's scenario only under the scenario's execution check", async () => {
    setFixtureLinkedGroup(GROUP);
    const surface = await resolve({ ...EXTERNAL, scheduledRunId: "run" });
    expect(names(surface)).toEqual(["fixture_linked"]);
    const tool = surface.fixture_linked as { execute(input: unknown, ctx: unknown): Promise<unknown> };
    const ctx = { session: { auth: { current: { attributes: EXTERNAL, authenticator: "telegram", principalId: "x", principalType: "user" }, initiator: null }, id: "s", turn: { id: "t", sequence: 1 } } };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    await expect(tool.execute({ action: "read" }, ctx)).rejects.toMatchObject({ code: "AGENT_SCHEDULE_EXECUTION_AUTHORIZATION_REVOKED" });
  });

  it("give a delegated child their reading actions alone", async () => {
    setFixtureLinkedGroup(GROUP);
    const surface = await resolve(EXTERNAL, "subagent");
    expect(names(surface)).toEqual(["fixture_linked"]);
    expect(actionsOf(surface.fixture_linked)).toEqual(["read"]);
  });

  it("give a child of a scheduled run no tool that is not for scenarios", async () => {
    const live = {
      ...LOADED_FIXTURE,
      runtime: { dynamicTools: { build: async () => [{ ...LINKED_TOOL, scenario: false }], names: ["fixture_linked"] } },
    };
    const child = (attributes: Record<string, unknown>) => connectorDynamicTools({
      channel: { kind: "subagent" },
      session: { auth: { current: { attributes, authenticator: "telegram", principalId: "x", principalType: "user" }, initiator: null } },
    } as never, "child", [live]);

    expect(names(await child(EXTERNAL))).toEqual(["fixture_linked"]);
    expect(names(await child({ ...EXTERNAL, scheduledRunId: "run" }))).toEqual([]);
  });

  it("keep a tool that is not for scenarios out of a scheduled run only, as the static tools", async () => {
    const live = {
      ...LOADED_FIXTURE,
      runtime: { dynamicTools: { build: async () => [{ ...LINKED_TOOL, scenario: false }], names: ["fixture_linked"] } },
    };
    const root = (attributes: Record<string, unknown>) => connectorDynamicTools({
      channel: { kind: "telegram" },
      session: { auth: { current: { attributes, authenticator: "telegram", principalId: "x", principalType: "user" }, initiator: null } },
    } as never, "root", [live]);

    // A wake-up in the conversation gets the live chat's tools; the connector refuses a change there itself.
    expect(names(await root({ ...EXTERNAL, conversationScheduleRunId: "wakeup" }))).toEqual(["fixture_linked"]);
    expect(names(await root({ ...EXTERNAL, scheduledRunId: "run" }))).toEqual([]);
  });

  it("give a private question only the reading view", async () => {
    setFixtureLinkedGroup(GROUP);
    const surface = await resolve({ ...EXTERNAL, privateQuestion: "true" });
    expect(names(surface)).toEqual(["fixture_linked"]);
    expect(actionsOf(surface.fixture_linked)).toEqual(["read"]);
  });
});
