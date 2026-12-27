/**
 * Telegram delivery error tests.
 *
 * Constructs covered:
 * - `explainDeliveryError`: every report of the Bot API server leads to its own remedy.
 */
import { describe, expect, it } from "vitest";

import { explainDeliveryError } from "./telegram-delivery.js";

describe("explainDeliveryError", () => {
  it.each([
    ["Connection refused", "OSINARA_TELEGRAM_DELIVERY_PORT_CLOSED"],
    ["Connection timed out", "OSINARA_TELEGRAM_DELIVERY_PORT_CLOSED"],
    ["No route to host", "OSINARA_TELEGRAM_DELIVERY_PORT_CLOSED"],
    ["Can't connect to the webhook", "OSINARA_TELEGRAM_DELIVERY_PORT_CLOSED"],
    ["Webhook connection closed", "OSINARA_TELEGRAM_DELIVERY_PORT_CLOSED"],
    ["SSL error {error:0A000086:SSL routines::certificate verify failed}", "OSINARA_TELEGRAM_DELIVERY_CERTIFICATE"],
    ["Failed to resolve host: Name or service not known", "OSINARA_TELEGRAM_DELIVERY_DNS"],
    ["Read timeout expired", "OSINARA_TELEGRAM_DELIVERY_SLOW"],
    ["Wrong response from the webhook: 502 Bad Gateway", "OSINARA_TELEGRAM_DELIVERY_NOT_READY"],
    ["Wrong response from the webhook: 401 Unauthorized", "OSINARA_TELEGRAM_DELIVERY_FORBIDDEN"],
    ["Wrong response from the webhook: 404 Not Found", "OSINARA_TELEGRAM_DELIVERY_OTHER_SERVER"],
    ["Wrong response from the webhook: 301 Moved Permanently", "OSINARA_TELEGRAM_DELIVERY_OTHER_SERVER"],
  ])("explains %s", (error, code) => {
    const explanation = explainDeliveryError(error);
    expect(explanation).toMatchObject({ cause: { message: expect.stringContaining(error) }, code });
    // The same words appear in the report of `osinara doctor`, which must not send people back to it.
    expect(explanation.hint).not.toContain("doctor");
  });

  it("points at the port exactly when the connection does not come up", () => {
    expect(explainDeliveryError("Connection timed out").hint).toContain("443");
    expect(explainDeliveryError("Wrong response from the webhook: 502 Bad Gateway").hint).not.toContain("443");
  });

  it("quotes a report it does not know instead of hiding it", () => {
    expect(explainDeliveryError("Something new")).toMatchObject({
      code: "OSINARA_TELEGRAM_DELIVERY_FAILED",
      message: expect.stringContaining("Something new"),
    });
  });
});
