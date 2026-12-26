/**
 * What in the server prevents Osinara from working, judged from collected facts.
 *
 * Exports:
 * - `HostFinding`: one remark for the person; `block` stops the installation, `confirm` asks whether to
 *   go on, `notice` only informs.
 * - `evaluateHost`: all remarks at once, the stopping ones first.
 * - `gigabytes`: a size in the form people compare with their hosting plan.
 *
 * Thresholds come from production measurements and are explained next to their values. Sizes follow
 * `free -m` and `df`: 1 MB is 1024 × 1024 bytes.
 */
import { packagesForCommands } from "../docker-setup/host-packages.js";
import { aptTarget, isAptFamily } from "../docker-setup/supported-distros.js";
import type { DiskFacts, HostFacts } from "./host-facts.js";

export type FindingSeverity = "block" | "confirm" | "notice";

export interface HostFinding {
  readonly code: string;
  /** What to do, or what to expect when going on. */
  readonly hint: string;
  readonly message: string;
  /** Present on the finding that apt can settle together with Docker. */
  readonly missingCommands?: readonly string[];
  readonly severity: FindingSeverity;
}

/** Search in memory computes with two threads; on one core it competes with the agent itself. */
const COMFORTABLE_CPUS = 2;

const MEGABYTE = 1024 ** 2;
const GIGABYTE = 1024 ** 3;

/** The database, the memory search and the agent do not start in less, even with swap. */
const MINIMUM_TOTAL_MEMORY = 1_900 * MEGABYTE;
/** The services reserve 2.3 GB for themselves; the system and running tools need the rest. */
const COMFORTABLE_TOTAL_MEMORY = 3_500 * MEGABYTE;
/** What a "4 GB" plan really reports is a little below 4096 MB. */
const RECOMMENDED_RAM = 3_500 * MEGABYTE;
const RECOMMENDED_TOTAL_MEMORY = 4_096 * MEGABYTE;
/** Smaller swap would not be felt next to 2.3 GB of services. */
const MINIMUM_SWAP_GIGABYTES = 2;

/** About 1.9 GB of images and the search model are downloaded, and images unpack to a multiple of that. */
const MINIMUM_IMAGE_DISK = 10 * GIGABYTE;
/** An update downloads a second set of images before it removes the first one. */
const COMFORTABLE_IMAGE_DISK = 20 * GIGABYTE;
/** Three safety copies are kept, and one reached 3.7 GB on a server in daily use. */
const COMFORTABLE_COPIES_DISK = 10 * GIGABYTE;

const SEVERITY_ORDER: readonly FindingSeverity[] = ["block", "confirm", "notice"];
const NEW_SERVER_HINT = "Возьмите обычный виртуальный сервер (KVM) с Ubuntu 24.04 и процессором Intel или AMD";

export function gigabytes(bytes: number): string {
  return `${(Math.round((bytes / GIGABYTE) * 10) / 10).toString().replace(".", ",")} ГБ`;
}

function platformFindings(facts: HostFacts): HostFinding[] {
  const findings: HostFinding[] = [];
  if (!facts.isRoot) {
    findings.push({
      code: "OSINARA_HOST_ROOT_REQUIRED",
      hint: "Выполните sudo -i, введите пароль и вставьте команду установки ещё раз",
      message: "Установка запущена без прав администратора, а без них нельзя настроить сервер",
      severity: "block",
    });
  }
  if (facts.architecture !== "x64") {
    findings.push({
      code: "OSINARA_HOST_ARCHITECTURE_UNSUPPORTED",
      hint: NEW_SERVER_HINT,
      message: `У сервера процессор ${facts.architecture}, а Osinara собрана только для Intel и AMD (x86_64)`,
      severity: "block",
    });
  }
  if (facts.glibcVersion === null) {
    findings.push({
      code: "OSINARA_HOST_LIBC_UNSUPPORTED",
      hint: NEW_SERVER_HINT,
      message: `Система ${facts.os?.prettyName ?? "на сервере"} не подходит: Osinara не работает на Alpine и похожих урезанных системах`,
      severity: "block",
    });
  }
  if (!facts.systemdRunning) {
    findings.push({
      code: "OSINARA_HOST_SYSTEMD_REQUIRED",
      hint: NEW_SERVER_HINT,
      message: "На сервере не работает systemd: эта часть Linux запускает программы сама, и без неё Osinara не сможет обновляться",
      severity: "block",
    });
  }
  return [...findings, ...virtualizationFindings(facts.containerType)];
}

function virtualizationFindings(containerType: string | null): HostFinding[] {
  // Null: the tool is absent, which the systemd finding already explains.
  if (containerType === null || containerType === "none") return [];
  if (containerType === "openvz") {
    return [{
      code: "OSINARA_HOST_VIRTUALIZATION_UNSUPPORTED",
      hint: "Попросите у хостера тариф с виртуализацией KVM или возьмите такой сервер у другого",
      message: "Сервер сделан по технологии OpenVZ, на ней Docker не работает",
      severity: "block",
    }];
  }
  if (containerType === "wsl") {
    return [{
      code: "OSINARA_HOST_VIRTUALIZATION_UNSUPPORTED",
      hint: NEW_SERVER_HINT,
      message: "Это Linux внутри Windows (WSL): Telegram не сможет до него достучаться, а бот остановится вместе с компьютером",
      severity: "block",
    }];
  }
  return [{
    code: "OSINARA_HOST_INSIDE_CONTAINER",
    hint: "Docker внутри контейнера работает, только если его разрешил владелец основного сервера. Надёжнее взять обычный виртуальный сервер (KVM)",
    message: `Это не отдельный сервер, а контейнер (${containerType}) на чужом: Docker может не запуститься`,
    severity: "confirm",
  }];
}

function processorFindings({ cpuCount }: HostFacts): HostFinding[] {
  if (cpuCount >= COMFORTABLE_CPUS) return [];
  return [{
    code: "OSINARA_HOST_CPU_LOW",
    hint: "Работать будет, но медленнее. Если ответы покажутся долгими, возьмите тариф с двумя ядрами",
    message: "У сервера одно ядро процессора",
    severity: "notice",
  }];
}

function swapAdvice(totalMemory: number): string {
  const size = Math.max(
    MINIMUM_SWAP_GIGABYTES,
    Math.ceil((RECOMMENDED_TOTAL_MEMORY - totalMemory) / GIGABYTE),
  );
  const file = "/swapfile-osinara";
  const commands = [
    `fallocate -l ${size}G ${file}`,
    `chmod 600 ${file}`,
    `mkswap ${file}`,
    `swapon ${file}`,
    `echo '${file} none swap sw 0 0' >> /etc/fstab`,
  ].join(" && ");
  return `Лучше всего тариф с 4 ГБ памяти. Можно обойтись файлом подкачки на ${size} ГБ: это место на диске вместо `
    + `недостающей памяти, бот будет медленнее. Выполните под root (войти: sudo -i): ${commands}`;
}

function memoryFindings(facts: HostFacts): HostFinding[] {
  const total = facts.memoryBytes + facts.swapBytes;
  const size = facts.swapBytes === 0
    ? `${gigabytes(facts.memoryBytes)} памяти`
    : `${gigabytes(facts.memoryBytes)} памяти и ${gigabytes(facts.swapBytes)} подкачки на диске`;
  if (total < MINIMUM_TOTAL_MEMORY) {
    return [{
      code: "OSINARA_HOST_MEMORY_INSUFFICIENT",
      hint: `${swapAdvice(total)}. Затем повторите установку`,
      message: `На сервере ${size}: этого не хватит, чтобы Osinara запустилась`,
      severity: "block",
    }];
  }
  if (total < COMFORTABLE_TOTAL_MEMORY) {
    return [{
      code: "OSINARA_HOST_MEMORY_LOW",
      hint: swapAdvice(total),
      message: `На сервере ${size}, а сама Osinara занимает больше 2 ГБ: бот может зависать или перезапускаться`,
      severity: "confirm",
    }];
  }
  if (facts.memoryBytes < RECOMMENDED_RAM) {
    return [{
      code: "OSINARA_HOST_MEMORY_BELOW_RECOMMENDED",
      hint: "Работать будет, но медленнее. Если ответы покажутся долгими, возьмите тариф с 4 ГБ памяти",
      message: `На сервере ${size}. Рекомендуем 4 ГБ памяти без учёта подкачки`,
      severity: "notice",
    }];
  }
  return [];
}

function diskLabel(disk: DiskFacts): string {
  return `На диске сервера с папкой ${disk.path} свободно ${gigabytes(disk.freeBytes)} из ${gigabytes(disk.totalBytes)}`;
}

function diskFindings({ applicationDisk, imageDisk }: HostFacts): HostFinding[] {
  const findings: HostFinding[] = [];
  if (imageDisk.freeBytes < MINIMUM_IMAGE_DISK) {
    findings.push({
      code: "OSINARA_HOST_DISK_INSUFFICIENT",
      hint: "Освободите место или увеличьте диск у хостера и повторите установку. Нужно не меньше 10 ГБ свободных, лучше 20",
      message: `${diskLabel(imageDisk)}: Osinara туда не поместится`,
      severity: "block",
    });
  } else if (imageDisk.freeBytes < COMFORTABLE_IMAGE_DISK) {
    findings.push({
      code: "OSINARA_HOST_DISK_LOW",
      hint: "Установить можно, но для обновлений лучше иметь 20 ГБ свободных: новая версия скачивается целиком до удаления старой",
      message: `${diskLabel(imageDisk)}: на установку хватит, на обновления может не хватить`,
      severity: "confirm",
    });
  }
  // On one shared disk the larger demand of the images has already been checked.
  if (applicationDisk.device !== imageDisk.device && applicationDisk.freeBytes < COMFORTABLE_COPIES_DISK) {
    findings.push({
      code: "OSINARA_HOST_COPIES_DISK_LOW",
      hint: "Перед каждым обновлением сюда сохраняется копия данных бота. Если место кончится, обновления остановятся, поэтому лучше иметь 10 ГБ свободных",
      message: `${diskLabel(applicationDisk)}: для копий данных может не хватить`,
      severity: "confirm",
    });
  }
  return findings;
}

function commandFindings(facts: HostFacts): HostFinding[] {
  // Without systemd its command is missing too, and that is one trouble, not two.
  const missing = facts.missingCommands.filter((command) => facts.systemdRunning || command !== "systemctl");
  if (missing.length === 0) return [];
  const installable = aptTarget(facts.os) !== null;
  const advice = isAptFamily(facts.os)
    ? `Поставьте их командой: apt-get install -y ${packagesForCommands(missing).join(" ")}`
    : "Поставьте их средствами вашей системы";
  return [{
    code: "OSINARA_HOST_COMMANDS_MISSING",
    hint: installable ? "Установка может поставить их сама" : `${advice}, затем повторите установку`,
    message: `На сервере нет программ, без которых Osinara не сможет обновляться: ${missing.join(", ")}`,
    missingCommands: missing,
    severity: installable ? "confirm" : "block",
  }];
}

/**
 * `continued`: an interrupted installation goes on. Its images may already take the disk that was free at
 * the start, so judging the disk again would forbid finishing what was allowed to begin.
 */
export function evaluateHost(facts: HostFacts, attempt: "continued" | "first" = "first"): HostFinding[] {
  const findings = [
    ...platformFindings(facts),
    ...processorFindings(facts),
    ...memoryFindings(facts),
    ...(attempt === "first" ? diskFindings(facts) : []),
    ...commandFindings(facts),
  ];
  return SEVERITY_ORDER.flatMap((severity) => findings.filter((finding) => finding.severity === severity));
}
