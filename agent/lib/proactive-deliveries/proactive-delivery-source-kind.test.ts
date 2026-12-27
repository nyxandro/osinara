/**
 * Kinds of stored bot messages as the model sees them (#596).
 *
 * Constructs covered:
 * - A core kind and a kind an installed connector declares are shown as they are.
 * - A stored kind nobody declares now (its connector was removed) reads as an ordinary bot message: the
 *   history renders without a kind and without an error.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../connectors/installed.js", async () => ({
  INSTALLED_CONNECTORS: [(await import("../../connectors/test-support/fixture/connector.js")).FIXTURE_CONNECTOR],
}));

const { deliverySourceKindOf, formatProactiveDeliveryContext } = await import("./proactive-delivery-context.js");

describe("delivery source kinds", () => {
  it("keeps the core's kinds and the ones installed connectors declare", () => {
    expect(["agent_schedule", "reminder", "reminder_timezone_followup", "fixture_notice"].map(deliverySourceKindOf))
      .toEqual(["agent_schedule", "reminder", "reminder_timezone_followup", "fixture_notice"]);
  });

  it("shows a kind nobody declares as an ordinary bot message", () => {
    const sourceKind = deliverySourceKindOf("retired_connector_notice");
    const context = formatProactiveDeliveryContext([{
      content: "Календарь отключён",
      deliveredAt: "2026-07-17T06:00:00.000Z",
      deliveryId: "1",
      scheduledFor: "2026-07-17T06:00:00.000Z",
      sourceId: "00000000-0000-4000-8000-000000000001",
      sourceKind,
      title: "Календарь",
    }], null, 4_000);

    expect(sourceKind).toBeNull();
    expect(context).toContain("Календарь отключён");
    expect(context).not.toContain("sourceKind");
  });
});
