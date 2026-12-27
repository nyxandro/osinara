/**
 * Why Docker refused a step of the installation, in words.
 *
 * Exports:
 * - `UNKNOWN_FAILURE_CODE`: the code of that last case.
 * - `explainDockerFailure`: the usual reasons a fresh server has; anything else names the step and the
 *   log. A stopped program and an already explained error pass through unchanged.
 */
import { technicalCause } from "../docker-setup/command-failure.js";
import { InstallerError } from "../errors.js";
import { HostCommandError } from "../process-runner.js";

/** Docker failed for a reason nobody has described yet. */
export const UNKNOWN_FAILURE_CODE = "OSINARA_INSTALL_DOCKER_STEP_FAILED";

interface Reason {
  readonly code: string;
  readonly hint: string;
  readonly message: string;
  readonly pattern: RegExp;
}

/** Phrases of Docker Engine and Compose; the first match wins. */
const REASONS: readonly Reason[] = [
  {
    code: "OSINARA_INSTALL_DISK_FULL",
    hint: "Освободите место на диске или увеличьте его у хостера и попробуйте ещё раз",
    message: "на диске сервера закончилось место",
    pattern: /no space left on device/iu,
  },
  {
    code: "OSINARA_INSTALL_PORT_UNAVAILABLE",
    hint: "Посмотрите, кто занял порты: ss -ltnp | grep -E ':(80|443|8082) '. Остановите эту программу и попробуйте ещё раз",
    message: "нужный порт занят другой программой",
    pattern: /port is already allocated|address already in use/iu,
  },
  {
    code: "OSINARA_INSTALL_DOCKER_UNREACHABLE",
    hint: "Запустите Docker командой systemctl restart docker и попробуйте ещё раз",
    message: "Docker не отвечает",
    pattern: /cannot connect to the docker daemon|is the docker daemon running|error during connect/iu,
  },
  {
    code: "OSINARA_INSTALL_DOCKER_NETWORK_FAILED",
    hint: "Обычно помогает перезагрузить сервер: после обновления системы сетевые модули ядра доступны только так. Затем повторите ту же команду",
    message: "Docker не смог настроить сеть",
    pattern: /iptables|nftables|failed to create network|could not find an available.*address pool/iu,
  },
];

export function explainDockerFailure(error: unknown, action: string, logPath: string): unknown {
  if (!(error instanceof HostCommandError)) return error;
  const found = REASONS.find(({ pattern }) => pattern.test(error.stderr));
  const cause = technicalCause(error);
  if (found !== undefined) {
    return new InstallerError(found.code, `Не удалось ${action}: ${found.message}`, { cause, hint: found.hint });
  }
  return new InstallerError(
    UNKNOWN_FAILURE_CODE,
    error.timedOut ? `Не удалось ${action}: Docker отвечал слишком долго` : `Не удалось ${action}: Docker сообщил об ошибке`,
    { cause, hint: `Попробуйте ещё раз. Если не поможет, точная причина записана в ${logPath}` },
  );
}
