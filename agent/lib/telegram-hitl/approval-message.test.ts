/**
 * Approval message composition tests.
 *
 * Constructs covered:
 * - `buildApprovalMessage`: header, verified facts, agent purpose and consequence in a fixed order.
 * - A reviewed label keeps its own punctuation; a bare one gets a sentence period.
 * - A model-authored purpose is labelled and bounded; it never replaces verified facts.
 * - `genericApprovalFacts`: an undescribed tool still shows readable, bounded fields.
 * - A model-authored key cannot forge a line that looks application-authored.
 */
import { describe, expect, it } from "vitest";

import { buildApprovalMessage, genericApprovalFacts } from "./approval-message.js";

describe("buildApprovalMessage", () => {
  it("puts the header first, then facts, purpose and consequence", () => {
    const text = buildApprovalMessage({
      actionLabel: "удалить письмо в Gmail",
      facts: ["Сервис: Gmail", "Письмо: abc123"],
      reason: "вы просили очистить рассылки за июль",
    });

    expect(text.split("\n\n")).toEqual([
      "Подтверждение: удалить письмо в Gmail.",
      "Сервис: Gmail\nПисьмо: abc123",
      "Зачем: вы просили очистить рассылки за июль",
      "Действие будет выполнено один раз. Автоматического повтора при ошибке не будет.",
    ]);
  });

  it("keeps punctuation authored in the label", () => {
    const text = buildApprovalMessage({
      actionLabel: "удалить регистрацию группы. Бот останется в чате.",
      facts: [],
    });
    expect(text.startsWith("Подтверждение: удалить регистрацию группы. Бот останется в чате.\n")).toBe(true);
  });

  it("falls back to a neutral header when the action is not described", () => {
    const text = buildApprovalMessage({ actionLabel: null, facts: [] });
    // Internal tool names are never shown to the user, so the neutral header stays generic.
    expect(text).toBe("Подтверждение: выполнение действия.\n\nДействие будет выполнено один раз. Автоматического повтора при ошибке не будет.");
  });

  it("omits the purpose line when the agent supplied nothing usable", () => {
    for (const reason of [undefined, null, "", "   ", 42, { text: "no" }]) {
      const text = buildApprovalMessage({
        actionLabel: "изменить напоминание",
        facts: ["ID: 1"],
        reason,
        });
      expect(text).not.toContain("Зачем:");
    }
  });

  it("bounds and flattens an oversized model purpose", () => {
    const text = buildApprovalMessage({
      actionLabel: "изменить напоминание",
      facts: [],
      reason: `${"я".repeat(500)}\n\nвторой абзац`,
    });
    const purpose = text.split("\n").find((row) => row.startsWith("Зачем:"))!;
    // A single bounded line keeps the model from pushing the buttons out of view.
    expect(purpose.length).toBeLessThanOrEqual(320);
    expect(text.split("\n").filter((row) => row.startsWith("Зачем:"))).toHaveLength(1);
  });
});

describe("genericApprovalFacts", () => {
  it("renders readable scalar fields for a tool without a description", () => {
    expect(genericApprovalFacts({
      action: "update",
      enabled: true,
      limit: 5,
      title: "Отчёт",
    })).toEqual([
      "action: update",
      "enabled: да",
      "limit: 5",
      "title: Отчёт",
    ]);
  });

  it("skips structures and bounds the number and length of fields", () => {
    const wide: Record<string, unknown> = { nested: { a: 1 }, list: [1, 2], long: "x".repeat(1000) };
    for (let index = 0; index < 20; index += 1) wide[`field${index}`] = `value${index}`;
    const facts = genericApprovalFacts(wide);

    expect(facts.some((fact) => fact.startsWith("nested"))).toBe(false);
    expect(facts.some((fact) => fact.startsWith("list"))).toBe(false);
    expect(facts.length).toBeLessThanOrEqual(8);
    expect(facts.every((fact) => fact.length <= 200)).toBe(true);
  });

  it("keeps a model-authored key from starting a line of its own", () => {
    const facts = genericApprovalFacts({ "x\nТочная команда": "любая\u2028команда" });
    expect(facts).toEqual(["x Точная команда: любая команда"]);
  });
});
