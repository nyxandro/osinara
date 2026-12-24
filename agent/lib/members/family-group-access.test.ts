/**
 * A removed member in the family's Telegram groups (#642).
 *
 * Constructs covered:
 * - The bot removes the person only where it is an administrator who may, and only an ordinary participant.
 * - Every other case is told apart: no right, an administrator, the group's own creator, already gone, Telegram failed.
 * - One group's failure leaves the others.
 * - A return lifts the ban in supergroups only, and never throws a present person out.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createFamilyGroupAccess } from "./family-group-access.js";

const BOT = 42;
const PERSON = { familyId: "family-1", telegramUserId: "777" };
const HOME = { telegram_chat_id: "-1001", title: "Дом" };

function access(input: { bot?: Record<string, unknown>; groups?: readonly { telegram_chat_id: string; title: string }[]; member?: Record<string, unknown>; refuse?: string }) {
  const call = vi.fn(async (method: string, body: Record<string, unknown>) => {
    if (method === input.refuse) return { body: { ok: false }, ok: false, status: 400 };
    const result = method === "getMe" ? { id: BOT }
      : method === "getChatMember" ? (body.user_id === BOT ? input.bot ?? { can_restrict_members: true, status: "administrator" } : input.member ?? { status: "member" })
      : true;
    return { body: { ok: true, result }, ok: true, status: 200 };
  });
  return { access: createFamilyGroupAccess({ call, groups: async () => input.groups ?? [HOME] }), call };
}

describe("family group access", () => {
  afterEach(() => vi.restoreAllMocks());

  it("bans an ordinary participant where the bot may", async () => {
    const { access: groups, call } = access({});

    await expect(groups.remove(PERSON)).resolves.toEqual([{ outcome: "removed", title: "Дом" }]);
    expect(call).toHaveBeenCalledWith("banChatMember", { chat_id: "-1001", user_id: 777 });
  });

  it.each([
    ["no_rights", { bot: { status: "member" } }],
    ["no_rights", { bot: { can_restrict_members: false, status: "administrator" } }],
    ["absent", { member: { status: "left" } }],
    ["absent", { member: { status: "kicked" } }],
    ["administrator", { member: { status: "administrator" } }],
    ["creator", { member: { status: "creator" } }],
  ])("answers %s and bans nobody", async (outcome, input) => {
    const { access: groups, call } = access(input);

    await expect(groups.remove(PERSON)).resolves.toEqual([{ outcome, title: "Дом" }]);
    expect(call.mock.calls.map(([method]) => method)).not.toContain("banChatMember");
  });

  it("reports a group Telegram refused and goes on with the rest", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { access: groups } = access({ groups: [HOME, { telegram_chat_id: "-1002", title: "Дача" }], refuse: "banChatMember" });

    await expect(groups.remove(PERSON)).resolves.toEqual([{ outcome: "failed", title: "Дом" }, { outcome: "failed", title: "Дача" }]);
  });

  it("lifts the ban on a return, only where Telegram keeps one", async () => {
    const { access: groups, call } = access({ groups: [HOME, { telegram_chat_id: "-55", title: "Старая" }] });

    await expect(groups.readmit(PERSON)).resolves.toEqual([]);
    expect(call.mock.calls).toEqual([["unbanChatMember", { chat_id: "-1001", only_if_banned: true, user_id: 777 }]]);
  });

  it("names the group that still keeps a returned person out", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { access: groups } = access({ refuse: "unbanChatMember" });

    await expect(groups.readmit(PERSON)).resolves.toEqual(["Дом"]);
  });
});
