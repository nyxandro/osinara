/**
 * Consequence wording shared by approval composition and settlement.
 *
 * Exports:
 * - `DEFAULT_CONSEQUENCE`, `GOOGLE_WORKSPACE_CONSEQUENCE`, the group policy sentences and the API
 *   key grant sentence.
 * - `allApprovalConsequences`: every sentence a settled prompt may need stripped, the installed connectors'
 *   declared ones included.
 *
 * Key constructs:
 * - Pure text only. The settlement path — including the background timeout sweep — must not pull a
 *   PostgreSQL repository in just to learn how a sentence is worded; connectors' sentences are read from
 *   their declarations, never from their loaded code.
 */
import { CONNECTOR_DECLARATIONS } from "../../connectors/declarations.js";

export const DEFAULT_CONSEQUENCE =
  "Действие будет выполнено один раз. Автоматического повтора при ошибке не будет.";

export const PROFILE_PROJECTION_ENABLE_CONSEQUENCE =
  "Подходящие факты из этой группы станут доступны в личных чатах только после доставки уведомления в группу. Настройка действует до отключения владельцем.";
export const PROFILE_PROJECTION_DISABLE_CONSEQUENCE =
  "Перенос будет отключён до следующего включения владельцем. Групповые факты больше не будут подбираться в личные профили по этой настройке. Факты в памяти группы и ранее отправленные ответы не удаляются.";

export const GOOGLE_WORKSPACE_CONSEQUENCE =
  "Команда будет выполнена один раз в текущем профиле. Автоматического повтора при ошибке не будет.";

export const GROUP_TOOLS_BASH_CONSEQUENCE =
  "Права группы будут заменены указанным списком. Bash позволяет выполнять команды и менять файлы группы; доступ к публичным сайтам идёт через защищённый шлюз. Личные файлы и авторизации не передаются. Текущие процессы группы будут остановлены.";
export const GROUP_TOOLS_NO_BASH_CONSEQUENCE =
  "Права группы будут заменены указанным списком. Bash и все скиллы, которым он нужен, будут отключены. Текущие процессы группы будут остановлены, её файлы сохранятся.";

export const API_KEY_GRANT_CONSEQUENCE =
  "Скрипты там смогут вызывать сервис этого ключа, но само значение ключа никто не увидит. Каждый вызов учитывается. Отозвать доступ можно в любой момент.";

export function allApprovalConsequences(): string[] {
  return [
    DEFAULT_CONSEQUENCE,
    PROFILE_PROJECTION_ENABLE_CONSEQUENCE,
    PROFILE_PROJECTION_DISABLE_CONSEQUENCE,
    GOOGLE_WORKSPACE_CONSEQUENCE,
    GROUP_TOOLS_BASH_CONSEQUENCE, GROUP_TOOLS_NO_BASH_CONSEQUENCE,
    API_KEY_GRANT_CONSEQUENCE,
    ...CONNECTOR_DECLARATIONS.flatMap((declaration) => declaration.approvalConsequences),
  ];
}
