/**
 * Whose clock a turn runs on.
 *
 * Constructs covered:
 * - An external group has one clock for everybody, whoever writes there.
 * - Elsewhere it is the saved zone of the person the turn answers; nobody's zone is guessed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { findUserTimezone } = vi.hoisted(() => ({ findUserTimezone: vi.fn() }));
vi.mock("../current-time-repository.js", () => ({ currentTimeRepository: { findUserTimezone } }));

import type { SessionAuth } from "../../runtime/context.js";
import { chatTimezone } from "./chat-timezone.js";

const USER = "00000000-0000-4000-8000-000000000001";
const auth = (attributes: Record<string, string>, principalId = USER, principalType = "user") =>
  ({ current: { attributes, authenticator: "telegram", principalId, principalType }, initiator: null }) as unknown as SessionAuth;

beforeEach(() => findUserTimezone.mockReset().mockResolvedValue("Asia/Tomsk"));

describe("chatTimezone", () => {
  it.each(["user", "service"])("gives an external group its own clock for a %s", async (principalType) => {
    expect(await chatTimezone(auth({ familyId: "family-1", groupType: "external" }, USER, principalType))).toBe("Europe/Moscow");
    expect(findUserTimezone).not.toHaveBeenCalled();
  });

  it.each([[{ familyId: "family-1" }], [{ familyId: "family-1", groupType: "family_private" }]])("reads the person's saved zone for %j", async (attributes) => {
    expect(await chatTimezone(auth(attributes))).toBe("Asia/Tomsk");
    expect(findUserTimezone).toHaveBeenCalledWith(USER, "family-1");
  });

  it("does not guess a zone nobody has named", async () => {
    findUserTimezone.mockResolvedValue(null);
    expect(await chatTimezone(auth({ familyId: "family-1" }))).toBeNull();
  });

  it.each([
    ["without a caller", { current: null, initiator: null } as unknown as SessionAuth],
    ["of a channel", auth({ familyId: "family-1" }, "telegram-channel:1", "service")],
    ["of a person without an account", auth({ familyId: "family-1" }, "telegram:101")],
  ])("knows no clock for a turn %s", async (_name, session) => {
    expect(await chatTimezone(session)).toBeNull();
    expect(findUserTimezone).not.toHaveBeenCalled();
  });
});
