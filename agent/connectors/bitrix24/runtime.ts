/**
 * The Bitrix24 connector's code as the core takes it (#597).
 *
 * Export:
 * - `load`: the owner's management tool with its disconnect card, the capture of the webhook the owner sends and the
 *   minute task that learns the chats the bot is in.
 *
 * `manage_bitrix24` shows only in the owner's private chat. A scenario of the owner keeps it for reading the
 * connection's state; a delegated child and a private question (`/me`) get nothing. The chat tool and the service
 * skill come with their steps.
 */
import { defineConnectorRuntime, type ConnectorRuntime } from "../host/contract.js";
import { manageBitrix24Card } from "./bitrix24-approval-cards.js";
import { bitrix24Capture } from "./bitrix24-capture.js";
import { bitrix24EventsSchedule } from "./bitrix24-events.js";
import manageBitrix24 from "./tools/manage-bitrix24.js";

export function load(): ConnectorRuntime {
  return defineConnectorRuntime({
    approvalCards: { manage_bitrix24: manageBitrix24Card },
    capture: bitrix24Capture,
    schedules: [bitrix24EventsSchedule()],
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
