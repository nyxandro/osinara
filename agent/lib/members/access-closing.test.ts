/**
 * What stops after a person's access is closed (#642).
 *
 * Constructs covered:
 * - Turns and tasks stop before the sandboxes, which a step still under way would open again.
 * - A step that fails is named to the owner and stops no other; what a service kept is passed on.
 * - A person without a personal folder has nothing connected: no connector is asked.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { type AccessClosingDependencies, createAccessClosing } from "./access-closing.js";

const PERSON = { familyId: "family-1", telegramUserId: "777", userId: "user-1" };

function dependencies(overrides: Partial<AccessClosingDependencies> = {}) {
  const order: string[] = [];
  const step = (name: string) => vi.fn(async () => { order.push(name); });
  const close = vi.fn(async (): Promise<{ leftover: string | null }> => { order.push("service"); return { leftover: null }; });
  return {
    close,
    order,
    value: {
      connections: [{ connection: { close, exists: vi.fn() }, title: "Почта" }],
      personalWorkspace: vi.fn(async () => "workspace-1"),
      publishApiKeys: step("keys"),
      stopBackgroundTasks: step("tasks"),
      stopSandboxes: step("sandboxes"),
      stopTurns: step("turns"),
      unavailableServices: [],
      withdrawApprovals: step("approvals"),
      ...overrides,
    } satisfies AccessClosingDependencies,
  };
}

describe("closing a person's access", () => {
  afterEach(() => vi.restoreAllMocks());

  it("stops the work before the sandboxes and closes the person's own services", async () => {
    const { close, order, value } = dependencies();

    await expect(createAccessClosing(value)(PERSON)).resolves.toEqual({ leftovers: [], unfinished: [] });

    expect(order.slice(0, 3)).toEqual(["turns", "tasks", "approvals"]);
    expect([...order.slice(3)].sort()).toEqual(["keys", "sandboxes", "service"]);
    expect(close).toHaveBeenCalledWith({ familyId: "family-1", userId: "user-1", workspaceId: "workspace-1" });
  });

  it("goes on after a failed step and names it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failed = dependencies({
      stopSandboxes: vi.fn().mockRejectedValue(new Error("runner is down")),
      stopTurns: vi.fn().mockRejectedValue(new Error("database is down")),
    });
    failed.close.mockResolvedValue({ leftover: "Календарь остался." });

    const closing = await createAccessClosing(failed.value)(PERSON);

    expect(closing.leftovers).toEqual(["Календарь остался."]);
    expect([...closing.unfinished].sort()).toEqual(["остановить идущие ответы", "остановить программы в песочнице"]);
    expect(failed.order).toEqual(expect.arrayContaining(["tasks", "approvals", "keys"]));
  });

  it("does not call a removal finished while a service that may hold their keys is down", async () => {
    const { value } = dependencies({ unavailableServices: ["Почта"] });

    await expect(createAccessClosing(value)(PERSON)).resolves.toEqual({ leftovers: [], unfinished: ["отключить Почта (сейчас не работает)"] });
  });

  it("asks no service about a person who never had a folder", async () => {
    const { close, value } = dependencies({ personalWorkspace: vi.fn(async () => null) });

    await expect(createAccessClosing(value)(PERSON)).resolves.toEqual({ leftovers: [], unfinished: [] });
    expect(close).not.toHaveBeenCalled();
  });
});
