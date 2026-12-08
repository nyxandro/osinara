/**
 * The Bitrix24 connector's code as the core takes it (#597).
 *
 * Export:
 * - `load`: the owner's management tool with its disconnect card, and the capture of the webhook the owner sends.
 *
 * `manage_bitrix24` shows only in the owner's private chat. A scenario of the owner keeps it for reading the
 * connection's state; a delegated child and a private question (`/me`) get nothing. The chat tool, the service
 * skill and the event polling come with their steps.
 */
import { defineConnectorRuntime, type ConnectorRuntime } from "../host/contract.js";
import { manageBitrix24Card } from "./bitrix24-approval-cards.js";
import { bitrix24Capture } from "./bitrix24-capture.js";
import manageBitrix24 from "./tools/manage-bitrix24.js";

export function load(): ConnectorRuntime {
  return defineConnectorRuntime({
    approvalCards: { manage_bitrix24: manageBitrix24Card },
    capture: bitrix24Capture,
    tools: [
      {
        child: "none",
        definition: manageBitrix24,
        name: "manage_bitrix24",
        privateQuestion: "none",
        scenario: true,
        zones: new Set(["owner"] as const),
      },
    ],
  });
}
