/**
 * Russian user-facing Telegram interface helpers.
 *
 * Exports:
 * - `localizeTelegramInputRequest`: translates approvals without changing response IDs.
 * - `TelegramInputRequest`: stable structural input used by the secure HITL renderer.
 */
import {
  buildApprovalMessage,
  genericApprovalFacts,
} from "./telegram-hitl/approval-message.js";
import {
  EXTERNAL_SCHEDULE_ACTION_LABELS,
  externalScheduleFacts,
} from "./telegram-hitl/external-schedule-approval.js";


const TOOL_ACTION_LABELS: Readonly<Record<string, string>> = {
  remove_group_file: "удалить файл внешней группы",
};

const MANAGED_ACTION_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  manage_api_keys: {
    grant: "выдать ключ API. Скрипты получателя смогут вызывать сервис ключа, само значение никто не увидит",
  },
  manage_chat_topics: {
    delete: "удалить тему этого чата вместе со всеми сообщениями в ней. Вернуть их будет нельзя",
  },
  manage_external_group_schedule: EXTERNAL_SCHEDULE_ACTION_LABELS,
  manage_family_invitation: {
    approve: "добавить участника в семью",
    create: "создать приглашение в семейного агента",
  },
  manage_family_member: {
    remove: "убрать человека из семьи и закрыть ему доступ к агенту",
  },
  manage_guest_access: {
    configure: "изменить инструменты и скиллы гостя",
    invite: "создать ссылку-приглашение для гостя. Кто первым её откроет, получит доступ к агенту в личном чате",
    revoke: "закрыть гостю доступ к агенту. Подключённые им сервисы отключатся, записи останутся запечатанными",
  },
  manage_network_access: {
    request: "открыть агенту доступ к адресу в вашей сети. Доступ получат песочницы семьи, внешние группы — нет",
  },
  manage_telegram_group: {
    register:
      "подключить Telegram-группу. Если чат уже подключён с другим типом, его история, workspace, память и сессии будут безвозвратно удалены",
    remove:
      "удалить регистрацию Telegram-группы и связанные данные Osinara. Бот останется участником Telegram-чата",
    update_policy:
      "изменить политику внешней Telegram-группы. Группа и бот останутся подключены",
    update_skills: "изменить список skills внешней Telegram-группы",
  },
};

interface TelegramInputOption {
  description?: string;
  id: string;
  label: string;
  style?: "danger" | "default" | "primary";
}

type TelegramJsonValue =
  | boolean
  | null
  | number
  | string
  | { readonly [key: string]: TelegramJsonValue }
  | readonly TelegramJsonValue[];

export interface TelegramInputRequest {
  action: {
    callId: string;
    input: Record<string, TelegramJsonValue>;
    kind: "tool-call";
    toolName: string;
  };
  kind: "tool-approval";
  options: TelegramInputOption[];
  prompt: string;
  requestId: string;
}

// A tool approval offers `approve` and `cancel`. No path emits `deny`, so no branch for it is kept.
const OPTION_LABELS: Readonly<Record<string, string>> = {
  approve: "Да, подтвердить",
  cancel: "Нет, отменить",
};

function approvalParameterLines(toolName: string, input: Record<string, unknown>): string[] {
  // Render only reviewed, user-understandable fields; unknown tool payloads remain hidden.
  const safe = (candidate: string): string => JSON.stringify(candidate).slice(1, -1);
  const value = (key: string): string | null => {
    const candidate = input[key];
    return typeof candidate === "string" && candidate ? safe(candidate) : null;
  };
  const line = (label: string, key: string): string[] => {
    const candidate = value(key);
    return candidate ? [`${label}: ${candidate}`] : [];
  };
  switch (toolName) {
    case "manage_telegram_group": {
      if (input.action === "remove") return line("Telegram chat ID", "telegramChatId");
      if (input.action === "update_skills") {
        const allowlist = Array.isArray(input.skillAllowlist)
          ? input.skillAllowlist.filter((item): item is string => typeof item === "string").join(", ")
          : null;
        return [
          ...line("Telegram chat ID", "telegramChatId"),
          ...(allowlist === null
            ? []
            : [`Полный список разрешённых skills: ${allowlist || "пуст"}`]),
        ];
      }
      if (input.action === "update_policy") {
        // An empty array is still a complete replacement and must be visible before approval.
        const allowlist = Array.isArray(input.toolAllowlist)
          ? input.toolAllowlist.filter((item): item is string => typeof item === "string").join(", ")
          : null;
        return [
          ...line("Telegram chat ID", "telegramChatId"),
          ...line("Режим сообщений", "messageMode"),
          ...(allowlist !== null
            ? [`Полный список разрешённых инструментов: ${allowlist || "пуст"}`]
            : []),
        ];
      }
      const registration = input.registration;
      if (!registration || typeof registration !== "object") return [];
      const values = registration as Record<string, unknown>;
      const rawAllowlist = values.toolAllowlist;
      const hasAllowlist = Array.isArray(rawAllowlist);
      const allowlist = Array.isArray(rawAllowlist)
        ? rawAllowlist.filter((item): item is string => typeof item === "string").join(", ")
        : "";
      const registrationLine = (label: string, key: string): string[] => {
        const candidate = values[key];
        return typeof candidate === "string" && candidate ? [`${label}: ${safe(candidate)}`] : [];
      };
      return [
        ...registrationLine("Название", "title"),
        ...registrationLine("Telegram chat ID", "telegramChatId"),
        ...registrationLine("Тип группы", "type"),
        ...registrationLine("Режим сообщений", "messageMode"),
        ...(hasAllowlist ? [`Разрешённые инструменты: ${allowlist || "пуст"}`] : []),
      ];
    }
    case "manage_chat_topics":
      return line("Тема", "title");
    case "manage_family_invitation":
      if (input.action === "create") return [];
      return [
        ...line("Кандидат", "candidateDisplayName"),
        ...line("Telegram user ID", "candidateTelegramUserId"),
      ];
    case "manage_family_member":
      // The presenter names the person from their record and lists what the removal touches.
      return line("Кого", "memberDisplayName");
    case "manage_guest_access": {
      if (input.action === "invite") return [];
      // Only the lists the call gives: a list it leaves out stays as it is (#474).
      const names = (key: string, label: string): string[] => {
        const list = input[key];
        if (!Array.isArray(list)) return [];
        const shown = list.filter((item): item is string => typeof item === "string").map(safe).join(", ");
        return [`${label}: ${shown || "нет"}`];
      };
      return [
        ...line("Гость", "guestDisplayName"),
        ...names("disabledTools", "Выключенные инструменты"),
        ...names("disabledSkills", "Выключенные скиллы"),
        ...names("grantedSkills", "Скиллы владельца"),
      ];
    }
    case "manage_network_access": {
      const address = value("address");
      const port = input.port;
      return [
        ...(address && typeof port === "number" ? [`Адрес: ${address}:${port}`] : []),
        ...line("Устройство", "purpose"),
      ];
    }
    case "manage_api_keys":
      return [
        ...line("Ключ", "name"),
        ...line("Кому", "target"),
        ...line("Telegram chat ID", "telegramChatId"),
      ];
    case "remove_group_file":
      return line("Путь", "path");
    case "manage_external_group_schedule":
      // The presenter adds the automation and group it targets; this keeps the card complete without them.
      return externalScheduleFacts(input);
    default:
      return [];
  }
}

function approvalActionLabel(toolName: string, input: Record<string, unknown>): string | null {
  const direct = TOOL_ACTION_LABELS[toolName];
  if (direct) return direct;
  const action = input.action;
  return typeof action === "string" ? MANAGED_ACTION_LABELS[toolName]?.[action] ?? null : null;
}

export function localizeTelegramInputRequest<T extends TelegramInputRequest>(request: T): T {
  // Option IDs remain unchanged because the runtime resolves callbacks by ID, not visible text.
  const options = request.options.map((option) => ({
    ...option,
    label: OPTION_LABELS[option.id] ?? option.label,
  }));
  const actionLabel = approvalActionLabel(request.action.toolName, request.action.input);
  const reviewed = approvalParameterLines(request.action.toolName, request.action.input);
  return {
    ...request,
    options,
    prompt: buildApprovalMessage({
      actionLabel,
      // A reviewed tool that shows no parameters chose that deliberately. Only a tool with no
      // description at all falls back to bounded scalar fields instead of an empty confirmation.
      facts: reviewed.length || actionLabel !== null
        ? reviewed
        : genericApprovalFacts(request.action.input),
    }),
  };
}
