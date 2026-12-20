/**
 * Credentialed Google Workspace execution boundary tests.
 *
 * Constructs covered:
 * - Reads and ordinary changes run at once; only a command that opens the user's data to other
 *   people waits for the owner's button, and is denied where no button can be shown.
 * - A delegated child and a scenario run (isolated or a wake-up in the conversation) only read.
 * - Execution rechecks current access/profile and preserves scope isolation.
 * - Exact argv transport treats shell metacharacters as ordinary data.
 * - The reminders' calendar-copy is kept by the bot: the model may read it but not change it.
 */
import { describe, expect, it, vi } from "vitest";

import type { GoogleIntegrationAuthorization } from "./google-integration-contract.js";
import executeGoogleWorkspace, {
  createGoogleWorkspaceExecutor,
} from "../tools/execute_google_workspace.js";

const personalAuth = {
  familyId: "00000000-0000-4000-8000-000000000001",
  role: "owner" as const,
  scope: "personal" as const,
  telegramUserId: "101",
  userId: "00000000-0000-4000-8000-000000000002",
  workspaceId: "00000000-0000-4000-8000-000000000003",
};
const familyAuth = {
  ...personalAuth,
  scope: "family" as const,
  workspaceId: "00000000-0000-4000-8000-000000000004",
};

const PERSON = {
  attributes: { telegramChatId: "101", telegramChatType: "private", telegramUserId: "101" },
  authenticator: "telegram",
  principalId: "user-1",
  principalType: "user",
};
const SCENARIO = { ...PERSON, attributes: { ...PERSON.attributes, scheduledRunId: "00000000-0000-4000-8000-000000000010" } };
const WAKEUP = { ...PERSON, attributes: { ...PERSON.attributes, conversationScheduleRunId: "00000000-0000-4000-8000-000000000011" } };
// The presser's fresh auth after a button press: no scenario attribute of its own.
const PRESSER = { ...PERSON, attributes: { ...PERSON.attributes, telegramApprovalContinuation: "true" } };

function turnOf(kind: string, current: object, initiator: object | null = null, extra: object = {}) {
  return { session: { auth: { current, initiator }, turn: { id: "turn-1", kind, sequence: 1 }, ...extra } } as never;
}

const PRIVATE_TURN = turnOf("conversation", PERSON);
const FAMILY_GROUP_TURN = turnOf("conversation", {
  ...PERSON,
  attributes: {
    groupId: "group-1", groupType: "family_private",
    telegramChatId: "-1001", telegramChatType: "supergroup", telegramUserId: "101",
  },
});
const SCHEDULED_TURN = turnOf("scheduled", SCENARIO);
const WAKEUP_TURN = turnOf("wakeup", WAKEUP);
// A continuation keeps the kind of the turn it resumes; the person who pressed the button acts in it.
const SCHEDULED_CONTINUATION_TURN = turnOf("scheduled", PRESSER, SCENARIO);
// A continuation the parked button does not tie to a wake-up — a background task's result is one.
const WAKEUP_CONTINUATION_TURN = turnOf("wakeup", PRESSER);
// The continuation of a wake-up's own button names its schedule (#618).
const WAKEUP_APPROVED_TURN = turnOf("wakeup", {
  ...PRESSER,
  attributes: { ...PRESSER.attributes, conversationScheduleId: "00000000-0000-4000-8000-000000000012" },
});
// Each lock holds on its own: the auth marks a scenario even where the turn kind does not.
const SCENARIO_INITIATOR_ONLY_TURN = turnOf("conversation", PERSON, SCENARIO);
// A background task's turn (#519) and the turn that brings its outcome to the chat.
const BACKGROUND_TASK = { ...PERSON, attributes: { ...PERSON.attributes, backgroundTaskId: "7" } };
const BACKGROUND_TASK_TURN = turnOf("background", BACKGROUND_TASK, BACKGROUND_TASK);
const BACKGROUND_TASK_REPORT_TURN = turnOf("wakeup", { ...PERSON, attributes: { ...PERSON.attributes, backgroundTaskEventId: "5" } });
const SUBAGENT_TURN = turnOf("subagent", PERSON, null, {
  parent: { callId: "call-agent", rootSessionId: "root", sessionId: "root", turn: { id: "turn-0", kind: "conversation", sequence: 1 } },
});

function approval(argv: string[], turn: never = PRIVATE_TURN) {
  return (executeGoogleWorkspace as unknown as {
    approval: (context: { session: unknown; toolInput?: { argv: string[] } }) => unknown;
  }).approval({ session: (turn as { session: unknown }).session, toolInput: { argv } });
}

function toolDescription(): string {
  return (executeGoogleWorkspace as unknown as { description: string }).description;
}

async function executeRaw(input: { argv: string[] }, turn: unknown = PRIVATE_TURN) {
  return await (executeGoogleWorkspace as unknown as {
    execute: (input: { argv: string[] }, ctx: unknown) => Promise<unknown>;
  }).execute(input, turn);
}

function dependencies(auth: GoogleIntegrationAuthorization = personalAuth) {
  const profile = { displayName: "owner@example.com", profileRef: "profile-1" };
  return {
    isMirrorCalendar: vi.fn().mockResolvedValue(false),
    resolveAuthorization: vi.fn().mockResolvedValue(auth),
    run: vi.fn().mockResolvedValue({ exitCode: 0, stderr: "", stdout: "{}" }),
    stageAttachments: vi.fn(async (argv: readonly string[]) => ({
      argv: [...argv], attachments: [] as Array<{ contentBase64: string; name: string }>,
    })),
    withAuthorizedExecution: vi.fn(async <T>(
      _auth: GoogleIntegrationAuthorization,
      operation: (accessToken: string, currentProfile: typeof profile) => Promise<T>,
    ): Promise<T> => await operation("live-access-token", profile)),
  };
}

const AUTO_FORWARDING = [
  "gmail", "users", "settings", "updateAutoForwarding",
  "--params", '{"userId":"me"}',
  "--json", '{"enabled":true,"emailAddress":"someone@example.com","disposition":"leaveInInbox"}',
];
const DRIVE_SHARING = [
  "drive", "permissions", "create",
  "--params", '{"fileId":"file-1"}', "--json", '{"role":"reader","type":"anyone"}',
];
const DOCUMENT_PUBLISHING = [
  "drive", "revisions", "update",
  "--params", '{"fileId":"file-1","revisionId":"head"}', "--json", '{"published":true,"publishAuto":true}',
];
const CALENDAR_SHARING = [
  "calendar", "acl", "insert",
  "--params", '{"calendarId":"primary"}', "--json", '{"role":"reader","scope":{"type":"user","value":"x@example.com"}}',
];

describe("execute_google_workspace approval", () => {
  it("runs reads and ordinary changes at once, in a private chat and in a family group", () => {
    for (const turn of [PRIVATE_TURN, FAMILY_GROUP_TURN]) {
      expect(approval(["calendar", "events", "list", "--params", "{}"], turn)).toBe("not-applicable");
      expect(approval(["calendar", "events", "insert", "--json", "{}"], turn)).toBe("not-applicable");
      expect(approval(["calendar", "events", "delete", "--params", '{"calendarId":"primary","eventId":"e"}'], turn))
        .toBe("not-applicable");
      expect(approval(["gmail", "+send", "--to", "a@example.com", "--subject", "Привет", "--body", "Текст"], turn))
        .toBe("not-applicable");
      expect(approval(["drive", "permissions", "delete", "--params", '{"fileId":"f","permissionId":"p"}'], turn))
        .toBe("not-applicable");
    }
  });

  it("asks the owner before a command opens the user's data to other people", () => {
    for (const argv of [AUTO_FORWARDING, DRIVE_SHARING, DOCUMENT_PUBLISHING, CALENDAR_SHARING]) {
      expect(approval(argv)).toBe("user-approval");
    }
  });

  it("denies such a command in a group turn, where no button can be shown", () => {
    for (const argv of [AUTO_FORWARDING, DRIVE_SHARING, CALENDAR_SHARING]) {
      expect(approval(argv, FAMILY_GROUP_TURN))
        .toMatchObject({ reason: expect.stringContaining("AGENT_APPROVAL_SURFACE_UNAVAILABLE"), type: "denied" });
    }
  });

  it.each([
    ["a delegated task", SUBAGENT_TURN, "AGENT_GOOGLE_WORKSPACE_SUBAGENT_WRITE_FORBIDDEN"],
    ["a background task", BACKGROUND_TASK_TURN, "AGENT_GOOGLE_WORKSPACE_SUBAGENT_WRITE_FORBIDDEN"],
    ["the report of a background task", BACKGROUND_TASK_REPORT_TURN, "AGENT_GOOGLE_WORKSPACE_SCENARIO_WRITE_FORBIDDEN"],
    ["an isolated scenario run", SCHEDULED_TURN, "AGENT_GOOGLE_WORKSPACE_SCENARIO_WRITE_FORBIDDEN"],
    ["an isolated scenario run continued after a button press", SCHEDULED_CONTINUATION_TURN,
      "AGENT_GOOGLE_WORKSPACE_SCENARIO_WRITE_FORBIDDEN"],
    ["a continuation that names no wake-up", WAKEUP_CONTINUATION_TURN, "AGENT_GOOGLE_WORKSPACE_SCENARIO_WRITE_FORBIDDEN"],
    ["a turn whose auth alone names a scenario", SCENARIO_INITIATOR_ONLY_TURN, "AGENT_GOOGLE_WORKSPACE_SCENARIO_WRITE_FORBIDDEN"],
  ] as const)("lets %s only read", async (_name, turn, code) => {
    expect(approval(["calendar", "+agenda", "--today"], turn)).toBe("not-applicable");
    for (const argv of [
      ["gmail", "+send", "--to", "a@example.com", "--subject", "s", "--body", "b"],
      AUTO_FORWARDING,
      // A Gmail message change gets the same refusal, not a hint to a tool the turn cannot use.
      ["gmail", "users", "messages", "trash", "--params", '{"userId":"me","id":"m"}'],
    ]) {
      expect(approval(argv, turn)).toMatchObject({ reason: expect.stringContaining(code), type: "denied" });
    }
    // Execution repeats the check before any credential is touched.
    await expect(executeRaw({ argv: ["calendar", "events", "insert", "--json", "{}"] }, turn))
      .rejects.toMatchObject({ code, isExpectedRefusal: true });
  });

  it.each([
    ["a wake-up in the conversation", WAKEUP_TURN],
    ["a wake-up continued after its own button press", WAKEUP_APPROVED_TURN],
  ] as const)("lets %s change Google like a live turn, the person's own task going on without them", async (_name, turn) => {
    expect(approval(["gmail", "+send", "--to", "a@example.com", "--subject", "s", "--body", "b"], turn)).toBe("not-applicable");
    expect(approval(["calendar", "events", "insert", "--json", "{}"], turn)).toBe("not-applicable");
    // Opening data to other people still waits for the owner's button, as in a live private turn.
    expect(approval(DRIVE_SHARING, turn)).toBe("user-approval");
    // Execution passes the presence check and goes on to the credentials, which this test does not provide.
    const outcome = await executeRaw({ argv: ["calendar", "events", "insert", "--json", "{}"] }, turn).catch((error: unknown) => error);
    expect(outcome).not.toMatchObject({ code: "AGENT_GOOGLE_WORKSPACE_SCENARIO_WRITE_FORBIDDEN" });
    expect(outcome).not.toMatchObject({ code: "AGENT_GOOGLE_WORKSPACE_SUBAGENT_WRITE_FORBIDDEN" });
  });

  it("reads a letter's file only into a file of the chat's folder, and takes a place to save to for nothing else (#618)", async () => {
    const get = ["gmail", "users", "messages", "attachments", "get", "--params", '{"userId":"me","messageId":"m","id":"a"}'];
    await expect(executeRaw({ argv: get })).rejects.toMatchObject({ code: "AGENT_GOOGLE_WORKSPACE_SAVE_TO_REQUIRED" });
    await expect(executeRaw({ argv: ["gmail", "+triage"], saveTo: "/workspace/personal/a.pdf" } as never))
      .rejects.toMatchObject({ code: "AGENT_GOOGLE_WORKSPACE_SAVE_TO_INVALID" });
    const schema = (executeGoogleWorkspace as unknown as { inputSchema: { shape: Record<string, unknown> } }).inputSchema.shape;
    expect(Object.keys(schema).sort()).toEqual(["argv", "saveTo"]);
  });

  it("denies unreviewed commands and raw Gmail message changes", () => {
    expect(approval(["auth", "export"])).toMatchObject({ type: "denied" });
    expect(approval([
      "gmail",
      "users",
      "messages",
      "trash",
      "--params",
      '{"userId":"me","id":"message-id"}',
    ])).toMatchObject({
      reason: expect.stringMatching(/manage_gmail_message/u),
      type: "denied",
    });
  });

  it("offers executable read examples through the actual approval boundary", () => {
    const examples = [...toolDescription().matchAll(/\[[^\[\]]+\]/gu)].map(match => JSON.parse(match[0]) as string[]);
    expect(examples.some(argv => argv[0] === "gmail" && argv[1] === "+triage")).toBe(true);
    expect(examples.some(argv => argv[0] === "calendar")).toBe(true);
    expect(examples.some(argv => argv[0] === "schema")).toBe(true);
    for (const argv of examples) expect(approval(argv)).toBe("not-applicable");
  });

  it("denies a replayed raw Gmail deletion before resolving credentials", async () => {
    await expect(executeRaw({
      argv: [
        "gmail",
        "users",
        "messages",
        "delete",
        "--params",
        '{"userId":"me","id":"message-id"}',
      ],
    })).rejects.toThrowError(/manage_gmail_message/u);
  });
});

describe("createGoogleWorkspaceExecutor", () => {
  it("does not execute after a mid-turn membership revocation", async () => {
    const deps = dependencies();
    deps.withAuthorizedExecution.mockRejectedValueOnce(
      new Error("AGENT_GOOGLE_WORKSPACE_ACCESS_DENIED: Доступ отозван"),
    );
    const execute = createGoogleWorkspaceExecutor(deps as never);

    await expect(execute({ argv: ["calendar", "events", "insert", "--json", "{}"] }, {} as never))
      .rejects.toThrowError(/AGENT_GOOGLE_WORKSPACE_ACCESS_DENIED/u);
    expect(deps.run).not.toHaveBeenCalled();
  });

  it.each([personalAuth, familyAuth])("uses only the live $scope profile", async (auth) => {
    const deps = dependencies(auth);
    const execute = createGoogleWorkspaceExecutor(deps as never);

    const result = await execute(
      { argv: ["calendar", "events", "list", "--params", "{}"] },
      {} as never,
    );

    expect(result).toMatchObject({ profileRef: "profile-1", scope: auth.scope });
    expect(deps.withAuthorizedExecution).toHaveBeenCalledWith(auth, expect.any(Function));
    expect(deps.run).toHaveBeenCalledWith(
      ["calendar", "events", "list", "--params", "{}"],
      "read",
      auth,
      "live-access-token",
      expect.anything(),
      [],
    );
  });

  it("sends a letter with the runner's copies of its files instead of the chat's paths (#618)", async () => {
    const deps = dependencies();
    const copies = [{ contentBase64: "YWt0", name: "акт.docx" }];
    deps.stageAttachments.mockResolvedValueOnce({
      argv: ["gmail", "+send", "--to", "a@example.com", "-a", "/attachments/1/акт.docx"], attachments: copies,
    });
    const execute = createGoogleWorkspaceExecutor(deps as never);

    await execute({ argv: ["gmail", "+send", "--to", "a@example.com", "-a", "/workspace/personal/акт.docx"] }, {} as never);

    expect(deps.run).toHaveBeenCalledWith(
      ["gmail", "+send", "--to", "a@example.com", "-a", "/attachments/1/акт.docx"],
      "mutation",
      personalAuth,
      "live-access-token",
      expect.anything(),
      copies,
    );
  });

  it("reads no token when a file to attach is missing", async () => {
    const deps = dependencies();
    deps.stageAttachments.mockRejectedValueOnce(Object.assign(new Error("нет файла"), { code: "AGENT_GOOGLE_WORKSPACE_ATTACHMENT_NOT_FOUND" }));
    const execute = createGoogleWorkspaceExecutor(deps as never);

    await expect(execute({ argv: ["gmail", "+send", "--to", "a@example.com", "-a", "/workspace/personal/нет.pdf"] }, {} as never))
      .rejects.toMatchObject({ code: "AGENT_GOOGLE_WORKSPACE_ATTACHMENT_NOT_FOUND" });
    expect(deps.withAuthorizedExecution).not.toHaveBeenCalled();
  });

  it("passes shell metacharacters as one unchanged argument", async () => {
    const deps = dependencies();
    const execute = createGoogleWorkspaceExecutor(deps as never);
    const dangerous = '$(touch /tmp/pwned); `id`; a && rm -rf /';

    await execute({
      argv: ["gmail", "+send", "--to", "a@example.com", "--subject", dangerous],
    }, {} as never);

    expect(deps.run.mock.calls[0]?.[0][5]).toBe(dangerous);
  });

  it("keeps live authorization active through the credentialed command", async () => {
    const deps = dependencies();
    let authorizationActive = false;
    deps.withAuthorizedExecution.mockImplementationOnce(async (_auth, operation) => {
      authorizationActive = true;
      try {
        return await operation("live-access-token", {
          displayName: "owner@example.com",
          profileRef: "profile-1",
        });
      } finally {
        authorizationActive = false;
      }
    });
    deps.run.mockImplementationOnce(async () => ({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({ authorizationActive }),
    }));
    const execute = createGoogleWorkspaceExecutor(deps as never);

    await expect(execute(
      { argv: ["calendar", "events", "list", "--params", "{}"] },
      {} as never,
    )).resolves.toMatchObject({ stdout: "{\"authorizationActive\":true}" });
    expect(authorizationActive).toBe(false);
  });

  it("rejects oversized output before it reaches the next model call", async () => {
    const deps = dependencies();
    deps.run.mockResolvedValueOnce({
      exitCode: 0,
      stderr: "",
      stdout: "x".repeat(300_000),
    });
    const execute = createGoogleWorkspaceExecutor(deps as never);

    await expect(execute(
      { argv: ["calendar", "events", "list", "--params", "{}"] },
      {} as never,
    )).rejects.toThrowError(/AGENT_GOOGLE_WORKSPACE_OUTPUT_TOO_LARGE/u);
  });

  it("returns a read's whole answer when it goes to a file, not to the model (#618)", async () => {
    const deps = dependencies();
    const stdout = JSON.stringify({ data: "QUJD".repeat(100_000), size: 300_000 });
    deps.run.mockResolvedValueOnce({ exitCode: 0, stderr: "", stdout });
    const execute = createGoogleWorkspaceExecutor(deps as never);

    await expect(execute({ argv: ["gmail", "users", "messages", "attachments", "get", "--params", "{}"], rawOutput: true }, {} as never))
      .resolves.toMatchObject({ completed: true, kind: "read", stdout });
  });

  it("reports bounded success after an oversized mutation result", async () => {
    const deps = dependencies();
    deps.run.mockResolvedValueOnce({
      exitCode: 0,
      stderr: "details".repeat(50_000),
      stdout: "result".repeat(50_000),
    });
    const execute = createGoogleWorkspaceExecutor(deps as never);

    await expect(execute(
      { argv: ["calendar", "events", "insert", "--json", "{}"] },
      {} as never,
    )).resolves.toEqual({
      completed: true,
      kind: "mutation",
      outputBytes: expect.any(Number),
      outputTruncated: true,
      profileRef: "profile-1",
      scope: "personal",
      stderr: "",
      stdout: "",
    });
  });

  it("stops inside the live profile lock when the approved profile was replaced", async () => {
    const deps = dependencies();
    const execute = createGoogleWorkspaceExecutor(deps as never);

    await expect(execute({
      argv: ["gmail", "users", "messages", "trash", "--params", "{}"],
      expectedProfileRef: "old-profile",
    }, {} as never)).rejects.toThrowError(/AGENT_GOOGLE_WORKSPACE_PROFILE_CHANGED/u);
    expect(deps.run).not.toHaveBeenCalled();
  });

  it.each([
    [["calendar", "events", "patch", "--params", '{"calendarId":"mirror@group.calendar.google.com","eventId":"osr1"}', "--json", "{}"], "mirror@group.calendar.google.com"],
    [["calendar", "+insert", "--calendar", "mirror@group.calendar.google.com", "--summary", "x", "--start", "a", "--end", "b"], "mirror@group.calendar.google.com"],
    [["calendar", "events", "move", "--params", '{"calendarId":"primary","eventId":"e1","destination":"mirror@group.calendar.google.com"}'], "mirror@group.calendar.google.com"],
    [["calendar", "events", "delete", '--params={"calendarId":"mirror@group.calendar.google.com","eventId":"osr1"}'], "mirror@group.calendar.google.com"],
    [["calendar", "+insert", "--calendar=mirror@group.calendar.google.com", "--summary", "x", "--start", "a", "--end", "b"], "mirror@group.calendar.google.com"],
  ])("keeps the model from changing the reminders' calendar-copy: %j", async (argv, mirror) => {
    const deps = dependencies();
    deps.isMirrorCalendar.mockResolvedValue(true);
    const execute = createGoogleWorkspaceExecutor(deps as never);

    await expect(execute({ argv }, {} as never)).rejects.toMatchObject({
      code: "AGENT_GOOGLE_CALENDAR_MIRROR_READ_ONLY",
    });
    expect(deps.isMirrorCalendar).toHaveBeenCalledWith(expect.arrayContaining([mirror]));
    expect(deps.run).not.toHaveBeenCalled();
  });

  it("lets the model read the calendar-copy and change its other calendars", async () => {
    const deps = dependencies();
    const execute = createGoogleWorkspaceExecutor(deps as never);

    await execute({ argv: ["calendar", "events", "list", "--params", '{"calendarId":"mirror@group.calendar.google.com"}'] }, {} as never);
    expect(deps.isMirrorCalendar).not.toHaveBeenCalled();
    await execute({ argv: ["calendar", "events", "insert", "--params", '{"calendarId":"primary"}', "--json", "{}"] }, {} as never);
    expect(deps.isMirrorCalendar).toHaveBeenCalledWith(["primary"]);
    expect(deps.run).toHaveBeenCalledTimes(2);
  });
});
