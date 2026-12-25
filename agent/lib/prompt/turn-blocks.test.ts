/**
 * Turn-scoped prompt block resolution tests.
 *
 * Constructs covered:
 * - Explicit blocks explain unavailable context within the current turn.
 * - An unresolvable environment produces an explicit fail-closed block, not a stale one.
 * - A failed external capability lookup degrades to an empty allowlist, matching execution policy.
 * - Scheduled-history instructions require the same successful application-core policy lookup.
 * - Unavailable memory is disclosed instead of looking like an empty result set.
 */
import type { SessionAuth, SessionAuthContext } from "../../runtime/context.js";
import type { ModelMessage } from "ai";
import { describe, expect, it, vi } from "vitest";

import type { ExternalGroupToolName } from "../tool-policy/group-tool-catalog.js";
import {
  createMemoryBlockResolver,
  createModeBlockResolver,
  createPreferenceBlockResolver,
  createReactionSetBlockResolver,
} from "./turn-blocks.js";
import { EMPTY_DELIVERY_MARKER } from "../../runtime/turn/step-history.js";
import { OPEN_MATTERS_RULES } from "./open-matters-fragments.js";
import { LINK_AND_COPY_BUTTON_RULES, REPLY_BUTTON_RULES } from "./reply-button-fragments.js";
import { formatReactionSetAnnouncement } from "../telegram-reaction-announcement.js";
import { TELEGRAM_DEFAULT_REACTIONS } from "../telegram-reaction-set.js";

// No message here refers elsewhere, so the journal is never read.
const NO_QUERY_CONTEXT = { previous: async () => [], replyTarget: async () => null };

const createProfile = vi.fn();
const allStillReadable = async (_auth: unknown, _conversationId: string, refs: readonly string[]) =>
  new Set(refs);
const TEST_TURN_ID = "turn-1";

function auth(attributes: SessionAuthContext["attributes"]): SessionAuth {
  return {
    current: {
      attributes,
      authenticator: "telegram",
      principalId: "user-1",
      principalType: "user",
    },
    initiator: null,
  };
}

function context(sessionAuth: SessionAuth, messages: readonly ModelMessage[] = []) {
  return { messages, session: { auth: sessionAuth, id: "session-1" } };
}

const privateAuth = auth({
  memoryScopes: ["personal", "family"],
  telegramActorId: "101",
  telegramActorKind: "telegram_user",
  telegramChatType: "private",
  telegramUserId: "101",
});

const externalAuth = auth({
  familyId: "family-1",
  groupId: "group-1",
  groupType: "external",
  memoryScopes: ["group"],
  role: "external",
  telegramActorId: "101",
  telegramActorKind: "telegram_user",
  telegramChatType: "supergroup",
  telegramUserId: "101",
  toolAllowlist: ["remember"],
});

const channelAuth: SessionAuth = {
  current: {
    attributes: {
      familyId: "family-1",
      groupId: "group-1",
      groupType: "external",
      memoryScopes: ["group"],
      role: "external",
      skillAllowlist: ["behavior-preferences"],
      telegramActorId: "-1001783384254",
      telegramActorKind: "telegram_channel",
      telegramChatType: "supergroup",
      toolAllowlist: ["remember"],
    },
    authenticator: "telegram",
    principalId: "telegram-channel:-1001783384254",
    principalType: "service",
  },
  initiator: null,
};

const reactionPolicy = vi.fn().mockResolvedValue(null);

describe("mode block resolution", () => {
  it("tells a guest's chat who the person is and what the owner turned off, and a member's nothing of it", async () => {
    const guestAuth = auth({ ...privateAuth.current!.attributes, familyId: "guest-family", role: "member" });
    const loadGuest = vi.fn().mockResolvedValue({
      familyId: "guest-family",
      policy: {
        active: true, disabledSkills: new Set(["pdf"]), disabledTools: new Set(["web_search", "bash"]),
        grantedApiKeys: ["imagegen"], grantedSkills: new Set(["image-gen"]), guestUserId: "user-1", hostFamilyId: "family-1",
      },
    });
    const resolve = createModeBlockResolver({
      loadCapabilities: vi.fn().mockResolvedValue(new Set()),
      loadGuest,
      loadReactionPolicy: reactionPolicy,
    });

    const guest = await resolve(context(guestAuth));
    expect(guest).toContain("This person is a guest of the agent's owner");
    expect(guest).toContain("The owner turned off for this guest: tools `bash`, `web_search`; skills `pdf`.");
    // What the owner gave them (#474): named, with the key's variable, and not theirs to change.
    expect(guest).toContain("The owner gave this guest skills `image-gen` and API keys `imagegen` (`IMAGEGEN_API_KEY`)");
    expect(guest).toContain("except the skills and API keys the owner gave this guest");
    expect(guest).not.toContain("Personal and family memory are available");
    expect(guest).not.toContain("Any family member manages the family's own skills");

    loadGuest.mockResolvedValue(null);
    const member = await resolve(context(guestAuth));
    expect(member).not.toContain("guest");
    expect(member).toContain("Personal and family memory are available");

    // A removed guest's run and unreadable limits leave the chat without a determined mode.
    loadGuest.mockResolvedValue({ familyId: "guest-family", policy: { active: true, disabledSkills: new Set(), disabledTools: new Set(), grantedApiKeys: [], grantedSkills: new Set(), guestUserId: "user-1", hostFamilyId: "family-1" } });
    expect(await resolve(context(guestAuth))).toContain("The owner has not given this guest any of the owner's skills or API keys.");
    loadGuest.mockResolvedValue({ familyId: "guest-family", policy: { active: false, disabledSkills: new Set(), disabledTools: new Set(), grantedApiKeys: [], grantedSkills: new Set(), guestUserId: "user-1", hostFamilyId: "family-1" } });
    expect(await resolve(context(guestAuth))).toContain("AGENT_CONVERSATION_ENVIRONMENT_INVALID");
    loadGuest.mockRejectedValue(new Error("connection terminated"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await resolve(context(guestAuth))).toContain("AGENT_CONVERSATION_ENVIRONMENT_INVALID");
    logged.mockRestore();
  });

  it("offers the group response outcomes only to a live root group turn", async () => {
    const resolve = createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities: vi.fn().mockResolvedValue(new Set()),
      loadReactionPolicy: reactionPolicy,
    });
    const scheduledCurrent = auth({ ...externalAuth.current!.attributes, scheduledRunId: "run-1" });

    const root = await resolve(context(externalAuth));
    const child = await resolve({ ...context(externalAuth), channel: { kind: "subagent" } });
    const nested = await resolve({ ...context(externalAuth), session: { auth: externalAuth, id: "session-1", parent: {} } });
    const scheduled = await resolve(context({ ...scheduledCurrent, initiator: scheduledCurrent.current }));
    const personal = await resolve(context(privateAuth));
    const scheduledPersonalAuth = auth({ ...privateAuth.current!.attributes, scheduledRunId: "run-1" });
    const scheduledPersonal = await resolve(context({
      ...scheduledPersonalAuth,
      initiator: scheduledPersonalAuth.current,
    }));
    const personalChild = await resolve({ ...context(privateAuth), channel: { kind: "subagent" } });

    // A child answers its parent, a scheduled run has no message to stay silent on, and a private
    // chat is direct by definition: none of them may learn the silence marker. A private root
    // meets it only in the result of a delivered voice note, never in its mode block.
    expect(root).toContain(EMPTY_DELIVERY_MARKER);
    expect(child).not.toContain(EMPTY_DELIVERY_MARKER);
    expect(nested).not.toContain(EMPTY_DELIVERY_MARKER);
    expect(scheduled).not.toContain(EMPTY_DELIVERY_MARKER);
    expect(personal).not.toContain(EMPTY_DELIVERY_MARKER);
    expect(scheduledPersonal).not.toContain(EMPTY_DELIVERY_MARKER);
    expect(personalChild).not.toContain(EMPTY_DELIVERY_MARKER);
  });

  it("names voice replies only where the voice tool is emitted and leaves how to the skill", async () => {
    const resolve = (capabilities: ReadonlySet<ExternalGroupToolName>) => createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities: vi.fn().mockResolvedValue(capabilities),
      loadReactionPolicy: reactionPolicy,
    });
    const grantedAuth = auth({
      ...externalAuth.current!.attributes,
      toolAllowlist: ["remember", "send_voice_message"],
    });
    const granted = resolve(new Set(["remember", "send_voice_message"]));

    const withoutGrant = await resolve(new Set(["remember"]))(context(externalAuth));
    const groupRoot = await granted(context(grantedAuth));
    const groupChild = await granted({ ...context(grantedAuth), channel: { kind: "subagent" } });

    expect(withoutGrant).not.toContain("voice message");
    expect(groupRoot).toContain("- answer with a voice message");
    // Delivery tags and spoken style are in the voice-replies skill, loaded before the call.
    expect(groupRoot).not.toContain("[warmly]");
    expect(groupChild).not.toContain("send_voice_message");
    expect(groupChild).not.toContain("voice message");
  });

  it("tells a scenario what it sends, a group's scenario its voice by the group's grant, and a private question nothing of it (#480)", async () => {
    const resolve = (capabilities: ReadonlySet<ExternalGroupToolName>) => createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities: vi.fn().mockResolvedValue(capabilities),
      loadReactionPolicy: reactionPolicy,
    });
    // A group's scenario keeps its own narrow list, which never names the voice tool.
    const groupScenario = auth({ ...externalAuth.current!.attributes, scheduledRunId: "run-1", toolAllowlist: ["search_memories"] });
    const withVoice = await resolve(new Set(["search_memories", "send_voice_message"]))(context(groupScenario));
    const withoutVoice = await resolve(new Set(["search_memories"]))(context(groupScenario));
    const privateScenario = await resolve(new Set())(context(auth({ ...privateAuth.current!.attributes, scheduledRunId: "run-1" })));
    const privateQuestion = await resolve(new Set(["send_voice_message"]))(context(auth({
      ...externalAuth.current!.attributes, privateQuestion: "true", toolAllowlist: ["send_voice_message"],
    })));

    expect(privateScenario).toContain("## Sending in a scenario");
    expect(withVoice).toContain("- A voice message: load `voice-replies`, then `send_voice_message`.");
    expect(withoutVoice).toContain("## Sending in a scenario");
    expect(withoutVoice).not.toContain("send_voice_message");
    expect(privateQuestion).not.toContain("## Sending in a scenario");
    expect(privateQuestion).not.toContain("voice message");
  });

  it("teaches answer buttons in the trusted zones, link and copy buttons everywhere, and none to a child", async () => {
    const resolve = createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities: vi.fn().mockResolvedValue(new Set(["remember"])),
      loadReactionPolicy: reactionPolicy,
    });

    const personal = await resolve(context(privateAuth));
    const personalChild = await resolve({ ...context(privateAuth), channel: { kind: "subagent" } });
    const external = await resolve(context(externalAuth));

    expect(personal).toContain(REPLY_BUTTON_RULES);
    expect(personal).toContain(LINK_AND_COPY_BUTTON_RULES);
    expect(personalChild).not.toContain("tg-button");
    expect(external).not.toContain(REPLY_BUTTON_RULES);
    expect(external).toContain(LINK_AND_COPY_BUTTON_RULES);
  });

  it("keeps a person's open matters only in a live private chat that can set a wake-up (#639)", async () => {
    const loadGuest = vi.fn().mockResolvedValue(null);
    const resolve = createModeBlockResolver({
      loadCapabilities: vi.fn().mockResolvedValue(new Set(["remember"])),
      loadGuest,
      loadReactionPolicy: reactionPolicy,
    });
    const familyAuth = auth({
      ...privateAuth.current!.attributes, familyId: "family-1", groupId: "group-1", groupType: "family_private",
      memoryScopes: ["family"], role: "member", telegramChatType: "supergroup",
    });
    const guestAuth = auth({ ...privateAuth.current!.attributes, familyId: "guest-family", role: "member" });
    const guestWithout = (tools: readonly string[]) => loadGuest.mockResolvedValue({
      familyId: "guest-family",
      policy: {
        active: true, disabledSkills: new Set(), disabledTools: new Set(tools), grantedApiKeys: [], grantedSkills: new Set(),
        guestUserId: "user-1", hostFamilyId: "family-1",
      },
    });

    const personal = await resolve(context(privateAuth));
    // A wake-up's turn has the rules of the live chat, and the list is what it wakes up for.
    const wakeup = await resolve(context(auth({ ...privateAuth.current!.attributes, conversationScheduleRunId: "run-1" })));
    const others = await Promise.all([
      resolve(context(familyAuth)),
      resolve(context(externalAuth)),
      resolve({ ...context(privateAuth), channel: { kind: "subagent" } }),
      resolve(context(auth({ ...privateAuth.current!.attributes, scheduledRunId: "run-1" }))),
    ]);
    guestWithout([]);
    const guest = await resolve(context(guestAuth));
    guestWithout(["manage_agent_schedule"]);
    const guestWithoutSchedules = await resolve(context(guestAuth));

    for (const block of [personal, wakeup, guest]) expect(block).toContain(OPEN_MATTERS_RULES);
    // Where there is no list, no other rule may send a matter to it: it would be kept nowhere.
    for (const block of [...others, guestWithoutSchedules]) expect(block).not.toMatch(/list of open matters|Открытые дела/u);
    expect(guestWithoutSchedules).toContain("## Chat notes");
  });

  it("teaches group and invitation administration only to the owner's private chat, skills to every member", async () => {
    const resolve = createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities: vi.fn().mockResolvedValue(new Set()),
      loadReactionPolicy: reactionPolicy,
    });
    const memberAuth = auth({ ...privateAuth.current!.attributes, role: "member" });
    const ownerAuth = auth({ ...privateAuth.current!.attributes, role: "owner" });

    const member = await resolve(context(memberAuth));
    const owner = await resolve(context(ownerAuth));

    expect(owner).toContain("owner_settings");
    // A member's chat has no tool for it: a rule naming one would send the model to a refusal.
    expect(member).not.toContain("owner_settings");
    expect(member).not.toContain("group-admin");
    expect(member).not.toContain("`api-keys`");
    for (const markdown of [owner, member]) expect(markdown).toContain("manage_skill");
  });

  it("keeps every transport directive away from a subagent child", async () => {
    const resolve = createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities: vi.fn().mockResolvedValue(new Set()),
      loadReactionPolicy: vi.fn().mockResolvedValue({ allowsAll: false, emoji: ["👍", "🔥"] }),
    });

    const root = await resolve(context(externalAuth));
    const child = await resolve({ ...context(externalAuth), channel: { kind: "subagent" } });
    const nested = await resolve({ ...context(privateAuth), session: { auth: privateAuth, id: "session-1", parent: {} } });

    // A child's answer becomes the parent's tool result, never a Telegram delivery, so the split
    // and reaction directives would only pollute that result.
    expect(root).toContain("[[split]]");
    expect(root).toContain("<telegram-reaction>");
    for (const block of [child, nested]) {
      expect(block).not.toContain("[[split]]");
      expect(block).not.toContain("<telegram-reaction>");
    }
  });

  it("resolves the verified profile for a trusted conversation", async () => {
    const resolve = createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities: vi.fn(),
      loadReactionPolicy: reactionPolicy,
    });

    const markdown = await resolve(context(privateAuth));

    expect(markdown).toContain("# Current mode: private chat");
  });

  it("ends the turn in silence when the mode of a group is unknown: strangers may read it", async () => {
    const resolve = createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null), loadCapabilities: vi.fn(), loadReactionPolicy: reactionPolicy,
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const markdown = await resolve(context({
      current: { attributes: { groupType: "external", telegramChatId: "-1009", telegramChatType: "supergroup" }, authenticator: "telegram", principalId: "telegram:303", principalType: "user" },
      initiator: null,
    }));
    logged.mockRestore();

    expect(markdown).toContain("<empty-delivery/>");
    expect(markdown).not.toContain("AGENT_");
  });

  it("returns an explicit fail-closed block instead of throwing on invalid auth", async () => {
    const resolve = createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities: vi.fn(),
      loadReactionPolicy: reactionPolicy,
    });

    const markdown = await resolve(context({ current: null, initiator: null }));

    expect(markdown).toContain("AGENT_CONVERSATION_ENVIRONMENT_INVALID");
    expect(markdown).toContain("<current_conversation_environment>");
    expect(markdown).not.toContain("# Current mode: private chat");
  });

  it("degrades to an empty allowlist when the live capability lookup fails", async () => {
    const loadCapabilities = vi.fn().mockRejectedValue(new Error("database unavailable"));
    const resolve = createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities,
      loadReactionPolicy: reactionPolicy,
    });

    const markdown = await resolve(context(externalAuth));

    expect(markdown).toContain("<external_group_capabilities>");
    expect(markdown).not.toContain("`remember`");
  });

  it("omits scheduled-history instructions when application-core policy lookup fails", async () => {
    const current = auth({
      ...externalAuth.current!.attributes,
      scheduledGroupHistory: "enabled",
      scheduledRunId: "run-1",
    });
    const scheduledAuth = { ...current, initiator: current.current };
    const resolve = createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities: vi.fn().mockRejectedValue(new Error("database unavailable")),
      loadReactionPolicy: reactionPolicy,
    });

    const markdown = await resolve(context(scheduledAuth));

    expect(markdown).not.toContain("read_scheduled_group_history");
  });

  it("includes scheduled-history instructions after application-core policy resolves", async () => {
    const current = auth({
      ...externalAuth.current!.attributes,
      scheduledGroupHistory: "enabled",
      scheduledRunId: "run-1",
    });
    const scheduledAuth = { ...current, initiator: current.current };
    const resolve = createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities: vi.fn().mockResolvedValue(new Set()),
      loadReactionPolicy: reactionPolicy,
    });

    const markdown = await resolve(context(scheduledAuth));

    expect(markdown).toContain("read_scheduled_group_history");
  });

  it("omits a capability revoked from the current database policy", async () => {
    const loadCapabilities = vi.fn().mockResolvedValue(new Set<ExternalGroupToolName>());
    const resolve = createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities,
      loadReactionPolicy: reactionPolicy,
    });

    const markdown = await resolve(context(externalAuth));

    expect(loadCapabilities).toHaveBeenCalledWith({ familyId: "family-1", groupId: "group-1" });
    expect(markdown).not.toContain("`remember`");
  });

  it("intersects the verified snapshot with the current database policy", async () => {
    const loadCapabilities = vi.fn().mockResolvedValue(
      new Set<ExternalGroupToolName>(["remember", "web_fetch"]),
    );
    const resolve = createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities,
      loadReactionPolicy: reactionPolicy,
    });

    const markdown = await resolve(context(externalAuth));

    // The granted remember surfaces through its memory contract; tools are not listed again.
    expect(markdown).toContain("`remember`");
  });

  it("does not describe human capabilities or skills to a channel actor", async () => {
    const loadCapabilities = vi.fn().mockResolvedValue(new Set(["remember"]));
    const resolve = createModeBlockResolver({
      loadGuest: vi.fn().mockResolvedValue(null),
      loadCapabilities,
      loadReactionPolicy: reactionPolicy,
    });

    const markdown = await resolve(context(channelAuth));

    expect(loadCapabilities).not.toHaveBeenCalled();
    // The text-only channel surface must not gain a reaction it could apply to a channel post.
    expect(reactionPolicy).not.toHaveBeenCalled();
    expect(markdown).not.toContain("## A reaction instead of a message");
    expect(markdown).not.toContain("`remember`");
    expect(markdown).not.toContain("`load_skill`");
  });
});

describe("memory block resolution", () => {
  const authorization = {
    familyId: "family-1",
    groupId: null,
    role: "owner" as const,
    scopes: ["personal" as const, "family" as const],
    telegramActorId: "101",
    telegramActorKind: "telegram_user" as const,
    telegramUserId: "101",
    userId: "user-1",
  };

  it("returns retrieved records for an authorized turn", async () => {
    const resolve = createMemoryBlockResolver({
      reportFailure: vi.fn(),
      authorize: () => authorization,
      createProfile,
      openSelectionWindow: async () => 1, recordOffered: vi.fn(), readableMemoryRefs: allStillReadable,
      queryContext: NO_QUERY_CONTEXT, retrieve: vi.fn().mockResolvedValue({
        diagnostics: { semanticBranchAvailable: true },
        memories: [],
        rankingByMemoryRef: new Map(),
        threads: { threads: [], totalCharacters: 0 },
      }),
    });

    const { memory: markdown } = await resolve(
      context(privateAuth, [{ content: "что купить?", role: "user" }] as ModelMessage[]),
      TEST_TURN_ID,
    );

    expect(markdown).toContain("active pipeline of the current implementation");
  });

  // Production, 01.11.2026: «Кинь ссылку на эти скилы» answered the agent's list that named pohuy.
  it("searches a referring reply together with the message it answers, and never for a child", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const replyTarget = vi.fn().mockResolvedValue("в чате лежит скилл pohuy");
    const retrieve = vi.fn().mockResolvedValue({ diagnostics: { semanticBranchAvailable: true }, memories: [],
      rankingByMemoryRef: new Map(), threads: { threads: [], totalCharacters: 0 } });
    const resolve = createMemoryBlockResolver({ reportFailure: vi.fn(), authorize: () => authorization,
      createProfile, openSelectionWindow: async () => 1, recordOffered: vi.fn(), readableMemoryRefs: allStillReadable,
      queryContext: { previous: vi.fn(), replyTarget }, retrieve,
    });
    const groupTurn = auth({ ...externalAuth.current!.attributes, telegramConversationId: "conversation-1", telegramTimelineSequence: "59975" });
    const envelope = `<current_telegram_message>\n${JSON.stringify({
      replyToSequenceId: "59699", senderDisplayName: "Олег", sourceSequence: "59976", text: "Кинь ссылку на эти скилы", triggeredBy: "reply_to_agent",
    })}\n</current_telegram_message>`;
    const messages = [{ content: envelope, role: "user" }] as ModelMessage[];

    await resolve(context(groupTurn, messages), TEST_TURN_ID);
    expect(replyTarget).toHaveBeenCalledWith({ conversationId: "conversation-1", sequenceId: "59699" });
    expect(retrieve).toHaveBeenLastCalledWith(authorization, "Кинь ссылку на эти скилы", expect.anything(), "в чате лежит скилл pohuy");
    expect(info.mock.calls.map((call) => JSON.parse(String(call[0])))).toContainEqual(
      expect.objectContaining({ code: "AGENT_MEMORY_RETRIEVAL_METRICS", queryContext: "reply" }));

    await resolve({ ...context(groupTurn, messages), channel: { kind: "subagent" } } as never, TEST_TURN_ID);
    expect(retrieve.mock.lastCall![3]).toBeNull();
    info.mockRestore();
  });

  it("drops the lowest-ranked records when the block outgrows its budget and counts them", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const memories = ["mem_first", "mem_second", "mem_third", "mem_fourth"].map((memoryRef) => ({
      content: `${memoryRef}:${"я".repeat(18_000)}`, kind: "fact", memoryRef,
    }));
    const resolve = createMemoryBlockResolver({ reportFailure: vi.fn(), authorize: () => authorization,
      createProfile, openSelectionWindow: async () => 1, recordOffered: vi.fn(), readableMemoryRefs: allStillReadable,
      queryContext: NO_QUERY_CONTEXT, retrieve: vi.fn().mockResolvedValue({ diagnostics: { semanticBranchAvailable: true }, memories,
        rankingByMemoryRef: new Map(), threads: { threads: [], totalCharacters: 0 } }),
    });

    try {
      const { memory: markdown } = await resolve(
        context(privateAuth, [{ content: "что купить?", role: "user" }] as ModelMessage[]),
        TEST_TURN_ID,
      );

      expect(markdown).toContain("mem_first:");
      expect(markdown).toContain("mem_second:");
      expect(markdown).not.toContain("mem_third:");
      expect(markdown).not.toContain("mem_fourth:");
      expect(JSON.parse(info.mock.calls[0]![0] as string)).toMatchObject({
        code: "AGENT_MEMORY_RETRIEVAL_METRICS", droppedMemories: 2, memories: 4,
        offeredMemories: 2, memoryRefs: ["mem_first", "mem_second"],
        memoryEvidence: [
          { memoryRef: "mem_first", position: 1, ranking: null },
          { memoryRef: "mem_second", position: 2, ranking: null },
        ],
      });
    } finally { info.mockRestore(); }
  });

  it("tells the show journal only about the records that survived the budget", async () => {
    const memories = ["mem_first", "mem_second", "mem_third", "mem_fourth"].map((memoryRef) => ({
      content: `${memoryRef}:${"я".repeat(18_000)}`, kind: "fact", memoryRef,
    }));
    const recordOffered = vi.fn();
    // The profile view renders a claim of the third record, which the budget is about to drop.
    const subjects = [{
      claims: [{ content: "короткое утверждение", memoryRef: "mem_third" }],
      label: "Пух", subjectRef: "subj_11111111111111111111111111111111",
    }];
    const resolve = createMemoryBlockResolver({ reportFailure: vi.fn(), authorize: () => authorization,
      createProfile: vi.fn().mockResolvedValue({ subjects }),
      openSelectionWindow: async () => 7, recordOffered, readableMemoryRefs: allStillReadable,
      queryContext: NO_QUERY_CONTEXT, retrieve: vi.fn().mockResolvedValue({ diagnostics: { semanticBranchAvailable: true }, memories,
        offered: { claimIdByMemoryRef: new Map() },
        rankingByMemoryRef: new Map(), threads: { threads: [], totalCharacters: 0 } }),
    });

    const conversationAuth = auth({
      memoryScopes: ["personal", "family"],
      telegramConversationId: "conversation-1",
      telegramTurnStartedAt: "2026-08-08T10:00:00.000Z",
      telegramUserId: "101",
    });

    await resolve(
      context(conversationAuth, [{ content: "что купить?", role: "user" }] as ModelMessage[]),
      TEST_TURN_ID,
    );

    expect(recordOffered).toHaveBeenCalledTimes(1);
    const [window, , offered, shownElsewhere] = recordOffered.mock.calls[0]!;
    expect(window).toMatchObject({ turnId: TEST_TURN_ID, turnOrdinal: 7 });
    expect(offered).toEqual([memories[0], memories[1]]);
    // The profile view is part of the block too; what it shows has to reach the journal as well.
    expect(shownElsewhere).toEqual(["mem_third"]);
  });

  // Only a turn without a card of its own carries the profile facts in this block: a delegated child.
  it("says so in the log when the profile and threads fill the ceiling by themselves", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const profileAuth = auth({
      memoryScopes: ["personal", "family"],
      telegramConversationId: "conversation-1",
      telegramTurnStartedAt: "2026-08-08T10:00:00.000Z",
      telegramUserId: "101",
    });
    const subjects = [{ claims: [{ content: "я".repeat(40_000), memoryRef: "mem_profile" }] }];
    const resolve = createMemoryBlockResolver({ reportFailure: vi.fn(), authorize: () => authorization,
      createProfile: vi.fn().mockResolvedValue({ subjects }),
      openSelectionWindow: async () => 1, recordOffered: vi.fn(), readableMemoryRefs: allStillReadable,
      queryContext: NO_QUERY_CONTEXT, retrieve: vi.fn().mockResolvedValue({ diagnostics: { semanticBranchAvailable: true },
        memories: [{ content: "важная запись", kind: "fact", memoryRef: "mem_first" }],
        offered: { claimIdByMemoryRef: new Map() },
        rankingByMemoryRef: new Map(), threads: { threads: [], totalCharacters: 0 } }),
    });

    try {
      const { memory: markdown } = await resolve({
        ...context(profileAuth, [{ content: "что купить?", role: "user" }] as ModelMessage[]),
        channel: { kind: "subagent" },
      }, TEST_TURN_ID);

      // The best match stays: an over-full profile must not leave the turn with no memory at all.
      expect(markdown).toContain("важная запись");
      expect(JSON.parse(warn.mock.calls[0]![0] as string)).toMatchObject({
        code: "AGENT_MEMORY_TURN_BLOCK_OVER_BUDGET", offeredMemories: 1, turnId: TEST_TURN_ID,
      });
    } finally { info.mockRestore(); warn.mockRestore(); }
  });

  it("returns no block when the turn carries no user text", async () => {
    const retrieve = vi.fn();
    const resolve = createMemoryBlockResolver({ reportFailure: vi.fn(), authorize: () => authorization, createProfile,
      openSelectionWindow: async () => 1, queryContext: NO_QUERY_CONTEXT, recordOffered: vi.fn(), readableMemoryRefs: allStillReadable,
      retrieve });

    expect(await resolve(context(privateAuth), TEST_TURN_ID)).toEqual({ memory: null, profileCard: null });
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("logs selected refs, text volume, and branch numbers without the question or memory content", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const memories = [
      { memoryRef: "mem_first", content: "Частная запись", kind: "fact" },
      { memoryRef: "mem_second", content: "Вторая запись", kind: "fact" },
    ];
    const diagnostics = {
      candidateLimitHit: true,
      queryCharacters: "Личный вопрос".length,
      queryChunks: 1,
      recentlyShown: 0,
      russianQualified: 3,
      russianMatched: 3,
      russianTopRank: 0.42,
      semanticQualified: 0,
      semanticMatched: 41,
      semanticTopSimilarity: 0.71,
      simpleQualified: 0,
      simpleMatched: 0,
      simpleTopRank: null,
    };
    const resolve = createMemoryBlockResolver({ reportFailure: vi.fn(), authorize: () => authorization, createProfile,
      openSelectionWindow: async () => 1, recordOffered: vi.fn(), readableMemoryRefs: allStillReadable,
      queryContext: NO_QUERY_CONTEXT, retrieve: vi.fn().mockResolvedValue({ diagnostics, memories, rankingByMemoryRef: new Map(),
        threads: { threads: [], totalCharacters: 0 } }),
    });
    try {
      await resolve(context(privateAuth, [{ role: "user", content: "Личный вопрос" }]), TEST_TURN_ID);
      const logged = JSON.parse(info.mock.calls[0]![0] as string);
      expect(logged).toMatchObject({ code: "AGENT_MEMORY_RETRIEVAL_METRICS", outcome: "succeeded",
        memoryRefs: ["mem_first", "mem_second"],
        memoryCharacters: "Частная записьВторая запись".length,
        memorySerializedCharacters: JSON.stringify(memories).length,
        profileCharacters: 0, threadRefs: [], usageTracked: false, ...diagnostics,
      });
      expect(JSON.stringify(logged)).not.toMatch(/Личный вопрос|Частная запись|Вторая запись/u);
    } finally { info.mockRestore(); }
  });

  it("logs where each offered record stood and which branches found it", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const memories = [
      { content: "Код домофона 4271", kind: "fact", memoryRef: "mem_first" },
      { content: "Без оценки", kind: "fact", memoryRef: "mem_second" },
    ];
    const rankingByMemoryRef = new Map([["mem_first", {
      branches: ["simple", "semantic"], fusedScore: 0.03, semanticSimilarity: 0.83,
    }]]);
    const resolve = createMemoryBlockResolver({ reportFailure: vi.fn(), authorize: () => authorization,
      createProfile: vi.fn().mockResolvedValue({ subjects: [] }),
      openSelectionWindow: async () => 3, recordOffered: vi.fn(), readableMemoryRefs: allStillReadable,
      queryContext: NO_QUERY_CONTEXT, retrieve: vi.fn().mockResolvedValue({ diagnostics: { semanticBranchAvailable: true }, memories,
        offered: { claimIdByMemoryRef: new Map() },
        rankingByMemoryRef, threads: { threads: [], totalCharacters: 0 } }),
    });
    const conversationAuth = auth({
      memoryScopes: ["personal", "family"],
      telegramConversationId: "conversation-1",
      telegramTurnStartedAt: "2026-08-08T10:00:00.000Z",
      telegramUserId: "101",
    });

    try {
      await resolve(
        context(conversationAuth, [{ content: "какой код домофона?", role: "user" }] as ModelMessage[]),
        TEST_TURN_ID,
      );

      const logged = JSON.parse(info.mock.calls[0]![0] as string);
      // The place is the one the model reads the record at. A record the ranking does not describe
      // says so instead of borrowing someone else's numbers.
      expect(logged).toMatchObject({ code: "AGENT_MEMORY_RETRIEVAL_METRICS", usageTracked: true,
        memoryEvidence: [
          { memoryRef: "mem_first", position: 1, ranking: {
            branches: ["simple", "semantic"], fusedScore: 0.03, semanticSimilarity: 0.83,
          } },
          { memoryRef: "mem_second", position: 2, ranking: null },
        ],
      });
      expect(JSON.stringify(logged)).not.toMatch(/домофон|4271|Без оценки/u);
    } finally { info.mockRestore(); }
  });

  it("does not count usage for a delegated child, though it inherits the conversation", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const openSelectionWindow = vi.fn(async () => 1);
    const resolve = createMemoryBlockResolver({ reportFailure: vi.fn(), authorize: () => authorization,
      createProfile: vi.fn().mockResolvedValue({ subjects: [] }), openSelectionWindow, recordOffered: vi.fn(),
      readableMemoryRefs: allStillReadable,
      queryContext: NO_QUERY_CONTEXT, retrieve: vi.fn().mockResolvedValue({ diagnostics: { semanticBranchAvailable: true },
        memories: [{ content: "Код домофона 4271", kind: "fact", memoryRef: "mem_first" }],
        offered: { claimIdByMemoryRef: new Map() },
        rankingByMemoryRef: new Map(), threads: { threads: [], totalCharacters: 0 } }),
    });
    const inherited = auth({
      memoryScopes: ["personal", "family"],
      telegramConversationId: "conversation-1",
      telegramTurnStartedAt: "2026-08-08T10:00:00.000Z",
      telegramUserId: "101",
    });

    try {
      await resolve({
        ...context(inherited, [{ content: "какой код домофона?", role: "user" }] as ModelMessage[]),
        channel: { kind: "subagent" },
      }, TEST_TURN_ID);

      // The child runs inside a turn of the conversation, not as one: no journal window, so none
      // of what it was offered can ever be counted as used.
      expect(openSelectionWindow).not.toHaveBeenCalled();
      expect(JSON.parse(info.mock.calls[0]![0] as string)).toMatchObject({
        code: "AGENT_MEMORY_RETRIEVAL_METRICS", outcome: "succeeded", usageTracked: false,
      });
    } finally { info.mockRestore(); }
  });

  it("discloses unavailable memory instead of throwing on authorization failure", async () => {
    const resolve = createMemoryBlockResolver({
      reportFailure: vi.fn(),
      openSelectionWindow: async () => 1, recordOffered: vi.fn(), readableMemoryRefs: allStillReadable,
      authorize: () => {
        throw new Error("AGENT_MEMORY_CONTEXT_INVALID: нет области памяти");
      },
      createProfile,
      queryContext: NO_QUERY_CONTEXT, retrieve: vi.fn(),
    });

    const { memory: markdown } = await resolve(
      context(privateAuth, [{ content: "что купить?", role: "user" }] as ModelMessage[]),
      TEST_TURN_ID,
    );

    expect(markdown).toContain("AGENT_MEMORY_UNAVAILABLE");
    expect(markdown).not.toContain("active pipeline of the current implementation");
  });

  it("discloses unavailable memory instead of throwing on retrieval failure", async () => {
    const resolve = createMemoryBlockResolver({
      reportFailure: vi.fn(),
      authorize: () => authorization,
      createProfile,
      openSelectionWindow: async () => 1, recordOffered: vi.fn(), readableMemoryRefs: allStillReadable,
      queryContext: NO_QUERY_CONTEXT, retrieve: vi.fn().mockRejectedValue(new Error("embedding service down")),
    });

    const { memory: markdown } = await resolve(
      context(privateAuth, [{ content: "что купить?", role: "user" }] as ModelMessage[]),
      TEST_TURN_ID,
    );

    expect(markdown).toContain("AGENT_MEMORY_UNAVAILABLE");
  });

  // People the selection merely found a record about stay out: over 14 days of a live group their
  // 7 333 profile facts were never used, and they were a third of every group memory block.
  it("builds the same-turn profile only from the verified author, reply and mention signals", async () => {
    const retrieve = vi.fn().mockResolvedValue({
      diagnostics: { semanticBranchAvailable: true },
      memories: [],
      rankingByMemoryRef: new Map(),
      threads: { threads: [], totalCharacters: 0 },
    });
    const profile = vi.fn().mockResolvedValue({
      generatedAt: "2026-08-08T10:00:00.000Z",
      profileViewRef: "view_11111111111111111111111111111111",
      subjects: [{
        claims: [],
        label: "Пётр",
        priority: "explicit_mention",
        subjectRef: "subj_11111111111111111111111111111111",
        totalCharacters: 0,
      }],
      totalCharacters: 0,
    });
    const resolve = createMemoryBlockResolver({
      reportFailure: vi.fn(),
      authorize: () => authorization,
      createProfile: profile,
      openSelectionWindow: async () => 1, recordOffered: vi.fn(), readableMemoryRefs: allStillReadable,
      queryContext: NO_QUERY_CONTEXT, retrieve,
    });
    const telegramAuth = auth({
      memoryScopes: ["personal", "family"],
      telegramConversationId: "conversation-1",
      telegramProfileMentionUserIds: ["202"],
      telegramProfileReplyUserId: "203",
      telegramProfileReplyTimelineSequence: "44",
      telegramTurnStartedAt: "2026-08-08T10:00:00.000Z",
      telegramUserId: "101",
    });

    const { memory: markdown } = await resolve(
      context(telegramAuth, [{ content: "что любит Пётр?", role: "user" }] as ModelMessage[]),
      TEST_TURN_ID,
    );

    expect(profile).toHaveBeenCalledWith(authorization, {
      conversationId: "conversation-1",
      currentTelegramUserId: "101",
      explicitMentionTelegramUserIds: ["202"],
      inContextMemoryRefs: new Set(),
      now: new Date("2026-08-08T10:00:00.000Z"),
      provenance: { sessionId: "session-1", turnId: TEST_TURN_ID },
      replyTelegramUserId: "203",
      replyTimelineSequence: "44",
    });
    expect(markdown).toContain("<verified_profile_view");
    expect(markdown).toContain('"priority":"explicit_mention"');
  });
});

describe("preference block resolution", () => {
  it("renders the one user-managed prompt of the current chat", async () => {
    const resolve = createPreferenceBlockResolver({
      authorize: () => ({
        conversationId: "conversation-1",
        sourceSequence: "1",
        telegramUserId: "101",
        timelineEntryId: "entry-1",
      }),
      get: vi.fn().mockResolvedValue({
        content: "Не добавляй шутки.",
        revision: 2,
        updatedAt: "2026-08-01T00:00:00.000Z",
      }),
    });

    const markdown = await resolve(context(privateAuth));

    expect(markdown).toContain('<chat_operational_instructions revision="2">');
    expect(markdown).toContain("Не добавляй шутки.");
  });

  it("says the notes are unavailable instead of silently dropping them when they cannot be read", async () => {
    // The notes hold current circumstances and open matters now, so a turn without them must know it.
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolve = createPreferenceBlockResolver({
      authorize: () => {
        throw new Error("AGENT_MEMORY_CONTEXT_INVALID: нет области памяти");
      },
      get: vi.fn(),
    });

    let markdown: string | null;
    try {
      markdown = await resolve(context(privateAuth));
    } finally { error.mockRestore(); }

    expect(markdown).toContain("AGENT_CHAT_NOTES_UNAVAILABLE");
    expect(markdown).not.toContain("<chat_operational_instructions");
  });
});

const reactionAuth = auth({
  memoryScopes: ["personal", "family"],
  telegramActorId: "101",
  telegramActorKind: "telegram_user",
  telegramChatId: "101",
  telegramChatType: "private",
  telegramUserId: "101",
});

describe("reaction set block resolution", () => {
  it("announces the default set for a chat that added no restriction", async () => {
    const loadReactionPolicy = vi.fn().mockResolvedValue({ allowsAll: true, emoji: [] });
    const resolve = createReactionSetBlockResolver({ loadReactionPolicy });

    const announcement = await resolve(context(reactionAuth));

    expect(loadReactionPolicy).toHaveBeenCalledWith("101");
    expect(announcement).toBe(formatReactionSetAnnouncement(TELEGRAM_DEFAULT_REACTIONS));
  });

  it("announces exactly the narrowed list of a chat", async () => {
    const resolve = createReactionSetBlockResolver({
      loadReactionPolicy: vi.fn().mockResolvedValue({ allowsAll: false, emoji: ["👍", "🔥"] }),
    });

    expect(await resolve(context(reactionAuth)))
      .toBe(formatReactionSetAnnouncement(["👍", "🔥"]));
  });

  it("stays silent while the same announcement is still in history", async () => {
    const resolve = createReactionSetBlockResolver({
      loadReactionPolicy: vi.fn().mockResolvedValue({ allowsAll: false, emoji: ["👍", "🔥"] }),
    });
    const announced = formatReactionSetAnnouncement(["👍", "🔥"]);

    expect(await resolve({
      ...context(reactionAuth),
      messages: [{ content: announced, role: "user" }],
    })).toBeNull();
  });

  it("announces again when the set changed under an older announcement", async () => {
    const resolve = createReactionSetBlockResolver({
      loadReactionPolicy: vi.fn().mockResolvedValue({ allowsAll: false, emoji: ["👍"] }),
    });

    expect(await resolve({
      ...context(reactionAuth),
      messages: [{ content: formatReactionSetAnnouncement(["👍", "🔥"]), role: "user" }],
    })).toBe(formatReactionSetAnnouncement(["👍"]));
  });

  it.each([
    ["reactions turned off", { allowsAll: false, emoji: [] }],
    ["unknown policy", null],
  ])("announces nothing for %s", async (_case, policy) => {
    const resolve = createReactionSetBlockResolver({
      loadReactionPolicy: vi.fn().mockResolvedValue(policy),
    });

    expect(await resolve(context(reactionAuth))).toBeNull();
  });

  it("announces nothing to a channel actor", async () => {
    const loadReactionPolicy = vi.fn();
    const resolve = createReactionSetBlockResolver({ loadReactionPolicy });

    expect(await resolve(context(channelAuth))).toBeNull();
    expect(loadReactionPolicy).not.toHaveBeenCalled();
  });

  it("discloses nothing instead of throwing when the lookup fails", async () => {
    const resolve = createReactionSetBlockResolver({
      loadReactionPolicy: vi.fn().mockRejectedValue(new Error("database unavailable")),
    });

    await expect(resolve(context(reactionAuth))).resolves.toBeNull();
  });
});
