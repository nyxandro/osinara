/**
 * Which package brings a command the server lacks.
 *
 * Exports:
 * - `packagesForCommands`: Debian and Ubuntu package names for missing commands, without repetitions.
 */
import { InstallerError } from "../errors.js";

const PACKAGE_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  bash: ["bash"],
  coreutils: [
    "df", "install", "ln", "mktemp", "mv", "readlink", "sha256sum", "sort", "stat", "tail",
  ],
  curl: ["curl"],
  diffutils: ["cmp"],
  findutils: ["find"],
  jq: ["jq"],
  mawk: ["awk"],
  openssl: ["openssl"],
  systemd: ["systemctl"],
  tar: ["tar"],
  "util-linux": ["flock"],
};

export function packagesForCommands(commands: readonly string[]): string[] {
  const packages = commands.map((command) => {
    const name = Object.keys(PACKAGE_COMMANDS).find((key) => PACKAGE_COMMANDS[key]!.includes(command));
    if (name === undefined) {
      throw new InstallerError(
        "OSINARA_INSTALL_COMMAND_PACKAGE_UNKNOWN",
        `На сервере нет команды ${command}, и установка не знает, из какого пакета её взять`,
        { hint: `Установите команду ${command} средствами вашей системы и повторите установку` },
      );
    }
    return name;
  });
  return [...new Set(packages)].sort();
}
