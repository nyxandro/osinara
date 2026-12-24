/**
 * Messages from a connector to people (#596).
 *
 * Exports, the core's own: `deliverNotice` — sent, recorded in the chat's history, with an optional button
 * pressed by its addressee; `noticeRecipients` — who hears about a workspace; `noticeTexts` — what was already said about a source; `deliverPrivateMessage` — one
 * protected message to a private chat, outside the model's context; `ConnectorNotice`, `NoticeRecipient`.
 */
export {
  type ConnectorNotice,
  deliverPrivateMessage,
  noticeRecipients,
  noticeTexts,
  type NoticeRecipient,
} from "../../lib/proactive-deliveries/connector-notices.js";
import { connectorNotices } from "../../lib/proactive-deliveries/connector-notices.js";

export const deliverNotice = connectorNotices.deliver;
