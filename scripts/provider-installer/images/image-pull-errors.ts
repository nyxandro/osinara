/**
 * Image download failures in words a person can act on.
 *
 * Exports:
 * - `translateImageFailure`: the final error after the last attempt, with the Engine's own error as cause.
 */
import { InstallerError } from "../errors.js";
import type { DockerEngineError } from "./engine-errors.js";
import type { ImageRegistry } from "./image-reference.js";

const REPEAT_HINT = "Затем повторите ту же команду: полностью скачанные части сохранятся, установка продолжится.";

function minutes(milliseconds: number): string {
  return `${Math.max(1, Math.ceil(milliseconds / 60_000))} мин`;
}

export function translateImageFailure(input: {
  readonly error: DockerEngineError;
  readonly logPath: string;
  readonly registry: ImageRegistry;
  /** How long nothing moved before we gave up; set for both kinds of standstill. */
  readonly stalledMs: number | null;
}): InstallerError {
  const { error, registry } = input;
  const storage = `хранилища ${registry.title}`;
  const hosts = registry.hosts.join(", ");
  const networkHint = `Проверьте, что сервер выходит в интернет, и спросите у хостинга, не закрыт ли доступ к адресам: ${hosts}. ${REPEAT_HINT}`;
  const standstill = input.stalledMs === null ? "слишком долго" : minutes(input.stalledMs);

  switch (error.kind) {
    case "access-denied":
      return new InstallerError(
        "OSINARA_INSTALL_IMAGE_ACCESS_DENIED",
        `Хранилище ${registry.title} отказалось отдать программу этому серверу`,
        {
          cause: error,
          hint: `Обычно так бывает, когда хранилище закрыто для адреса сервера или его страны. Попробуйте позже той же командой; если отказ повторится, поможет сервер в другой стране. Адреса хранилища: ${hosts}.`,
        },
      );
    case "engine-unavailable":
      return new InstallerError(
        "OSINARA_INSTALL_DOCKER_UNAVAILABLE",
        "Docker на этом сервере не отвечает",
        {
          cause: error,
          hint: "Посмотрите его состояние командой «systemctl status docker». Если он остановлен, запустите его командой «systemctl start docker» и повторите ту же команду.",
        },
      );
    case "network":
      return new InstallerError(
        "OSINARA_INSTALL_IMAGE_REGISTRY_UNREACHABLE",
        `Не удалось скачать программу из ${storage}: связь не устанавливается или обрывается`,
        { cause: error, hint: networkHint },
      );
    case "no-space":
      return new InstallerError(
        "OSINARA_INSTALL_IMAGE_NO_SPACE",
        "На диске сервера закончилось место, программа не поместилась",
        {
          cause: error,
          hint: `Свободное место показывает команда «df -h». Освободите его или увеличьте диск у хостинга. ${REPEAT_HINT}`,
        },
      );
    case "not-found":
      return new InstallerError(
        "OSINARA_INSTALL_IMAGE_NOT_FOUND",
        `В хранилище ${registry.title} нет нужной части программы для этого сервера`,
        {
          cause: error,
          hint: `Скачайте свежий установщик той же командой, что и в первый раз. Если ошибка повторится, сообщите разработчику её код; подробности записаны в ${input.logPath}.`,
        },
      );
    case "rate-limit":
      return new InstallerError(
        "OSINARA_INSTALL_IMAGE_RATE_LIMITED",
        `Хранилище ${registry.title} временно ограничило скачивание для адреса этого сервера`,
        {
          cause: error,
          hint: error.retryAfterMs === null
            ? "Такое бывает, когда с одного адреса качают многие. Повторите ту же команду через час, если не поможет — через шесть часов: полностью скачанные части сохранятся."
            : `Повторите ту же команду через ${minutes(error.retryAfterMs)}: полностью скачанные части сохранятся.`,
        },
      );
    case "stalled":
      return new InstallerError(
        "OSINARA_INSTALL_IMAGE_DOWNLOAD_STALLED",
        `Скачивание из ${storage} остановилось: за ${standstill} не пришло ничего нового, повторные попытки не помогли`,
        { cause: error, hint: networkHint },
      );
    case "unpack-stalled":
      return new InstallerError(
        "OSINARA_INSTALL_IMAGE_UNPACK_STALLED",
        `Программа скачана, но Docker не смог её распаковать: ${standstill} без движения`,
        {
          cause: error,
          hint: "Скорее всего, диск сервера перегружен или очень медленный. Остановите лишние программы и повторите ту же команду.",
        },
      );
    case "engine-failure":
      return new InstallerError(
        "OSINARA_INSTALL_IMAGE_PULL_FAILED",
        "Docker не смог скачать или сохранить часть программы",
        {
          cause: error,
          hint: `Повторите ту же команду. Если ошибка вернётся, её причина записана в ${input.logPath}.`,
        },
      );
  }
}
