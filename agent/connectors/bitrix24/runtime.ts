/**
 * The Bitrix24 connector's code as the core takes it (#597).
 *
 * Export:
 * - `load`: the owner's management tool with its cards, the chat tool of the owner and of linked groups, the capture
 *   of the webhook the owner sends and the minute task that learns the chats the bot is in.
 *
 * `manage_bitrix24` shows only in the owner's private chat. A scenario of the owner keeps it for reading the
 * connection's state; a delegated child and a private question (`/me`) get nothing. `bitrix24_chat` is built for
 * each step from the live link: see `tools/bitrix24-chat.ts`. The service skill `bitrix24` — connecting, links and
 * the daily archive's steps — comes wherever `manage_bitrix24` is, that is to the owner in the private chat.
 */
import { defineConnectorRuntime, type ConnectorRuntime } from "../host/contract.js";
import { manageBitrix24Card } from "./bitrix24-approval-cards.js";
import { bitrix24Capture } from "./bitrix24-capture.js";
import { bitrix24EventsSchedule } from "./bitrix24-events.js";
import { bitrix24ChatTools } from "./tools/bitrix24-chat.js";
import manageBitrix24 from "./tools/manage-bitrix24.js";

export function load(): ConnectorRuntime {
  return defineConnectorRuntime({
    approvalCards: { manage_bitrix24: manageBitrix24Card },
    capture: bitrix24Capture,
    dynamicTools: { build: (caller) => bitrix24ChatTools.build(caller), names: ["bitrix24_chat"] },
    schedules: [bitrix24EventsSchedule()],
    serviceSkills: [{ environments: new Set(["private"]), name: "bitrix24", tools: ["manage_bitrix24"] }],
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
