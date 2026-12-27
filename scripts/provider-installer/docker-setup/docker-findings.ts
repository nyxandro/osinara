/**
 * Why the Docker already on the server cannot be used, in words, next to the other remarks.
 *
 * Exports:
 * - `describeUnsuitableDocker`: one stopping remark with what to do. The installer never changes such a
 *   Docker itself: other programs of the owner may live in it.
 */
import type { HostFinding } from "../preflight/host-checks.js";
import type { UnsuitableDocker } from "./docker-status.js";
import { MINIMUM_COMPOSE_VERSION, MINIMUM_ENGINE_VERSION } from "./docker-status.js";

const DOCS_URL = "https://docs.docker.com/engine/install/";
const DATA_WARNING = "Если в этом Docker работает что-то ещё, сначала сохраните его данные";
const RESTART_WARNING = "Все контейнеры на сервере при этом ненадолго остановятся";
const COMPOSE_UPDATE = "для Docker с официального сайта — apt-get install docker-compose-plugin, "
  + "для пакета docker.io на Ubuntu — apt-get install docker-compose-v2";

function finding(code: string, message: string, hint: string): HostFinding {
  return { code, hint, message, severity: "block" };
}

export function describeUnsuitableDocker(docker: UnsuitableDocker): HostFinding {
  switch (docker.reason) {
    case "snap":
      return finding(
        "OSINARA_DOCKER_SNAP",
        "Docker на сервере установлен из магазина Snap. Он не видит папку /opt/osinara и не запускает программы с защитой, которую включает Osinara",
        `${DATA_WARNING}. Затем удалите его командой snap remove docker и повторите установку: она предложит поставить обычный Docker`,
      );
    case "podman":
      return finding(
        "OSINARA_DOCKER_PODMAN",
        `Вместо Docker на сервере работает другая программа, podman ${docker.version}. Osinara с ней не работает`,
        "Удалите подмену командой apt-get remove podman-docker (сам podman останется) и повторите установку: она предложит поставить Docker",
      );
    case "engine-too-old":
      return finding(
        "OSINARA_DOCKER_TOO_OLD",
        `На сервере старый Docker ${docker.engineVersion}, а нужен ${MINIMUM_ENGINE_VERSION} или новее`,
        `Обновите его по инструкции ${DOCS_URL} и повторите установку. ${RESTART_WARNING}`,
      );
    case "compose-missing":
      return finding(
        "OSINARA_DOCKER_COMPOSE_MISSING",
        `Docker ${docker.engineVersion} на сервере есть, но без дополнения Compose, которое запускает Osinara`,
        `Поставьте его: ${COMPOSE_UPDATE}. Затем повторите установку`,
      );
    case "compose-too-old":
      return finding(
        "OSINARA_DOCKER_COMPOSE_TOO_OLD",
        `Дополнение Docker Compose на сервере старое: ${docker.composeVersion}, а нужно ${MINIMUM_COMPOSE_VERSION} или новее`,
        `Обновите его: ${COMPOSE_UPDATE}. Затем повторите установку`,
      );
    case "cgroup":
      // Version 2 with another driver is a deliberate setting, version 1 is an old system.
      return docker.cgroupVersion === "2"
        ? finding(
            "OSINARA_DOCKER_CGROUP_DRIVER",
            `Docker на сервере настроен делить память и процессор сам (${docker.cgroupDriver}), а Osinara нужно, чтобы это делал systemd`,
            `Уберите настройку native.cgroupdriver из файла /etc/docker/daemon.json, перезапустите Docker командой systemctl restart docker и повторите установку. ${RESTART_WARNING}`,
          )
        : finding(
            "OSINARA_DOCKER_CGROUP_V1",
            "Система на сервере делит память и процессор между программами по-старому (cgroup v1), Osinara на ней не запустится",
            "Нужна Ubuntu 22.04 или новее либо Debian 12 или новее. Проще всего взять чистый сервер с такой системой",
          );
  }
}
