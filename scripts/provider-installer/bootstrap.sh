#!/usr/bin/env bash
# Template of install.sh: puts the `osinara` program of one release on a Linux server and starts
# `osinara install`. build-bootstrap.sh writes the release version and the program's SHA-256 into it.
#
#   curl -fsSL https://github.com/nyxandro/osinara/releases/latest/download/install.sh | bash
#
# Key constructs:
# - `main`, called on the last line: a script cut off by a broken connection only defines functions.
# - `keep_installed_program`: a repeated run does not download the program again.
# - `download_program`: continues an interrupted download, also the one of a previous run.
# - `install_program`: checks the copy root will run, then replaces the old program by a rename.
#
# The syntax stays readable for dash, otherwise `| sh` would end in a syntax error instead of the
# explanation that bash is needed.

RELEASE_VERSION='@OSINARA_RELEASE_VERSION@'
PROGRAM_SHA256='@OSINARA_CLI_SHA256@'

PROGRAM_PATH='/usr/local/bin/osinara'
# One line, "VERSION SHA256": which release the program came from. self-update.ts writes it too.
RECORD_PATH='/usr/local/lib/osinara/cli-release'
ROOT_DOWNLOADS='/var/cache/osinara-install'
RELEASES_URL='https://github.com/nyxandro/osinara/releases'
ISSUES_URL='https://github.com/nyxandro/osinara/issues'

# Attempts in a row that brought no new bytes. One that did starts the count again.
MAX_FRUITLESS_ATTEMPTS=5
STALL_SECONDS=30

CURL_WRITE_ERROR=23

# Exit codes of sysexits(3).
EXIT_USAGE=64
EXIT_DATA=65
EXIT_UNAVAILABLE=69
EXIT_CANNOT_CREATE=73
EXIT_NO_PERMISSION=77

say() {
  printf '%s\n' "$1"
}

# Arguments: stable error code, what happened, what to do.
explain() {
  printf '✗ %s (%s)\n  Что сделать: %s\n' "$2" "$1" "$3" >&2
  explained=yes
}

# Arguments: exit code, then those of `explain`.
fail() {
  local status="$1"
  shift
  explain "$@"
  exit "$status"
}

is_root() {
  [ "$(id -u)" -eq 0 ]
}

as_root() {
  if is_root; then "$@"; else sudo "$@"; fi
}

on_exit() {
  local status=$?
  if [ -n "$staged_path" ]; then as_root rm -f -- "$staged_path"; fi
  if [ "$status" -ne 0 ] && [ "$explained" = no ]; then
    explain OSINARA_BOOTSTRAP_FAILED \
      "Подготовка остановилась на непредвиденной ошибке, она показана строкой выше" \
      "Вставьте команду установки ещё раз. Если ошибка повторится, пришлите её текст: ${ISSUES_URL}"
  fi
}

on_interrupt() {
  explained=yes
  printf '\n%s\n' "Остановлено. Чтобы продолжить с этого же места, вставьте команду установки ещё раз." >&2
  exit 130
}

require_supported_server() {
  local system machine
  system="$(uname -s)"
  machine="$(uname -m)"
  if [ "$system" != Linux ]; then
    fail "$EXIT_UNAVAILABLE" OSINARA_BOOTSTRAP_SYSTEM_UNSUPPORTED \
      "Команда запущена не на сервере с Linux: эта система называется ${system}" \
      "Подключитесь к серверу (ssh root@АДРЕС_СЕРВЕРА) и вставьте команду установки уже там"
  fi
  case "$machine" in
    x86_64) ;;
    aarch64 | arm*)
      fail "$EXIT_UNAVAILABLE" OSINARA_BOOTSTRAP_ARCHITECTURE_UNSUPPORTED \
        "У сервера процессор ARM (${machine}), а Osinara собрана только для Intel и AMD (x86_64)" \
        "Возьмите сервер с процессором Intel или AMD. У хостера такие тарифы обычно отмечены x86"
      ;;
    *)
      fail "$EXIT_UNAVAILABLE" OSINARA_BOOTSTRAP_ARCHITECTURE_UNSUPPORTED \
        "У сервера процессор ${machine}, а Osinara собрана только для 64-битных Intel и AMD (x86_64)" \
        "Возьмите сервер с 64-битным процессором Intel или AMD"
      ;;
  esac
}

# Under `curl | bash` standard input is the script itself, so the answers come from /dev/tty.
require_terminal() {
  if ! (: </dev/tty >/dev/tty) 2>/dev/null; then
    fail "$EXIT_UNAVAILABLE" OSINARA_BOOTSTRAP_TERMINAL_REQUIRED \
      "Установка задаёт вопросы, а окна терминала, где на них ответить, нет" \
      "Подключитесь к серверу по SSH и вставьте команду установки в открывшееся окно. Если запускаете её одной строкой через ssh, добавьте ключ -t"
  fi
}

require_commands() {
  local command
  for command in cat id install mkdir mktemp mv rm sha256sum sleep sort stat tail; do
    if ! command -v "$command" >/dev/null 2>&1; then
      fail "$EXIT_UNAVAILABLE" OSINARA_BOOTSTRAP_COMMAND_MISSING \
        "На сервере нет стандартной программы ${command}" \
        "Поставьте набор основных программ: apt-get update && apt-get install -y coreutils"
    fi
  done
}

find_downloader() {
  if command -v curl >/dev/null 2>&1; then
    downloader=curl
  elif command -v wget >/dev/null 2>&1; then
    downloader=wget
  else
    fail "$EXIT_UNAVAILABLE" OSINARA_BOOTSTRAP_DOWNLOADER_MISSING \
      "На сервере нет ни curl, ни wget, скачать программу нечем" \
      "Поставьте curl (apt-get update && apt-get install -y curl) и вставьте команду установки ещё раз"
  fi
}

# Asked before the download: the person is still at the keyboard.
require_administrator() {
  if is_root; then return 0; fi
  if ! command -v sudo >/dev/null 2>&1; then
    fail "$EXIT_NO_PERMISSION" OSINARA_BOOTSTRAP_ROOT_REQUIRED \
      "Для установки нужны права администратора, а программы sudo на сервере нет" \
      "Войдите под пользователем root (команда: su -) и вставьте команду установки ещё раз"
  fi
  # Not `sudo -v`: it asks for a password even where a cloud image allows its user everything without one.
  if sudo -n true 2>/dev/null; then return 0; fi
  say "Для установки нужны права администратора. Введите пароль, с которым вы вошли на сервер (при вводе он не виден)."
  if ! sudo true; then
    fail "$EXIT_NO_PERMISSION" OSINARA_BOOTSTRAP_ROOT_REQUIRED \
      "Получить права администратора не удалось: пароль не подошёл или вашему пользователю sudo не разрешён" \
      "Вставьте команду установки ещё раз или войдите под пользователем root (команда: su -)"
  fi
}

checksum_of() {
  local line
  line="$(sha256sum <"$1")"
  printf '%s\n' "${line%% *}"
}

has_checksum() {
  [ -f "$1" ] && [ "$(checksum_of "$1")" = "$PROGRAM_SHA256" ]
}

is_newer() {
  [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n 1)" = "$1" ]
}

# The installed file is never started to learn its version: it may be damaged. The record names the
# version and counts only while its checksum is the checksum of the file. A program without a valid
# record is damaged or older than the record itself, so it is replaced.
keep_installed_program() {
  local installed_sha256 recorded_version recorded_sha256
  if [ ! -f "$PROGRAM_PATH" ] || [ ! -x "$PROGRAM_PATH" ]; then return 1; fi
  installed_sha256="$(checksum_of "$PROGRAM_PATH")"
  if [ "$installed_sha256" = "$PROGRAM_SHA256" ]; then
    say "✓ Программа osinara ${RELEASE_VERSION} уже на сервере, скачивать её не нужно"
    return 0
  fi
  if [ ! -r "$RECORD_PATH" ]; then return 1; fi
  read -r recorded_version recorded_sha256 <"$RECORD_PATH" || return 1
  if [ "$recorded_sha256" != "$installed_sha256" ]; then return 1; fi
  if ! is_newer "$recorded_version" "$RELEASE_VERSION"; then return 1; fi
  say "✓ На сервере уже есть программа osinara новее: ${recorded_version}. Оставляю её"
}

size_of() {
  if [ -f "$1" ]; then stat -c %s "$1"; else printf '0\n'; fi
}

# The checksum protects the content, so the flags only care about visible progress and dead links.
fetch_program() {
  local url
  url="${RELEASES_URL}/download/v${RELEASE_VERSION}/osinara-linux-x64"
  if [ "$downloader" = curl ]; then
    # Through a pipe: curl from snap, the one Ubuntu suggests first, may not open files in these folders.
    curl --fail --location --proto '=https' --tlsv1.2 --progress-bar \
      --connect-timeout "$STALL_SECONDS" --speed-limit 1000 --speed-time "$STALL_SECONDS" \
      --continue-at "$(size_of "$1")" "$url" | { cat >>"$1" || exit "$CURL_WRITE_ERROR"; }
  else
    wget --no-verbose --show-progress --progress=bar:force --tries=1 --timeout="$STALL_SECONDS" \
      --continue --output-document="$1" "$url"
  fi
}

# Exit codes of curl(1) and wget(1) in words.
explain_download_failure() {
  case "${downloader}:$1" in
    curl:6) say "сервер не нашёл адрес github.com: не работает DNS" ;;
    curl:7) say "не удалось связаться с GitHub" ;;
    wget:4) say "связь с GitHub не установилась или прервалась" ;;
    curl:28) say "GitHub не отвечает или связь с ним замерла" ;;
    curl:22 | wget:8) say "GitHub отказался отдать файл" ;;
    curl:35 | curl:60 | wget:5) say "не удалось установить защищённое соединение с GitHub" ;;
    *) say "связь с GitHub прервалась" ;;
  esac
}

fail_disk_write() {
  fail "$EXIT_CANNOT_CREATE" OSINARA_BOOTSTRAP_DISK_WRITE_FAILED \
    "Не удалось записать программу на диск: скорее всего, на нём закончилось место" \
    "Посмотрите свободное место командой df -h, освободите хотя бы 1 ГБ и вставьте команду установки ещё раз"
}

download_program() {
  local file="$1" damaged=0 fruitless=0 reason size status
  if has_checksum "$file"; then return 0; fi
  if [ "$(size_of "$file")" -gt 0 ]; then
    say "Продолжаю скачивать программу установки с места, где связь прервалась"
  else
    say "Скачиваю программу установки, это около 130 МБ"
  fi
  while :; do
    size="$(size_of "$file")"
    status=0
    fetch_program "$file" || status=$?
    if [ "$status" -eq 0 ] && has_checksum "$file"; then return 0; fi

    if [ "$status" -eq 0 ]; then
      # The first time the damage may come from the continued part, so the second try starts from zero.
      rm -f -- "$file"
      damaged=$((damaged + 1))
      if [ "$damaged" -ge 2 ]; then
        fail "$EXIT_DATA" OSINARA_BOOTSTRAP_CHECKSUM_MISMATCH \
          "Скачанная программа дважды не совпала с той, что выпустили разработчики. Запускать её нельзя" \
          "Повторите позже или с другого сервера: файл портит сеть по дороге. Если не поможет, сообщите: ${ISSUES_URL}"
      fi
      reason="файл пришёл повреждённым"
    else
      case "${downloader}:${status}" in "curl:${CURL_WRITE_ERROR}" | wget:3) fail_disk_write ;; esac
      reason="$(explain_download_failure "$status")"
    fi

    if [ "$(size_of "$file")" -gt "$size" ]; then fruitless=0; fi
    fruitless=$((fruitless + 1))
    if [ "$fruitless" -ge "$MAX_FRUITLESS_ATTEMPTS" ]; then
      fail "$EXIT_UNAVAILABLE" OSINARA_BOOTSTRAP_DOWNLOAD_FAILED \
        "Программу установки скачать не удалось: ${reason}" \
        "Проверьте, что у сервера есть интернет и открывается https://github.com, и вставьте команду установки ещё раз: скачанное сохранено"
    fi
    # GitHub also refuses to continue a file that is already complete but wrong.
    case "${downloader}:${status}:${fruitless}" in curl:22:2 | curl:33:2 | wget:8:2) rm -f -- "$file" ;; esac
    say "! Попытка не удалась: ${reason}. Пробую ещё раз"
    sleep $((fruitless * 5))
  done
}

install_program() {
  local file="$1"
  if ! as_root mkdir -p -m 0755 "${PROGRAM_PATH%/*}" "${RECORD_PATH%/*}"; then fail_disk_write; fi
  # Beside the target, because a rename replaces the program at once only within one disk.
  staged_path="$(as_root mktemp "${PROGRAM_PATH%/*}/.osinara.XXXXXX")"
  if ! as_root install -o root -g root -m 0755 "$file" "$staged_path"; then fail_disk_write; fi
  if ! has_checksum "$staged_path"; then fail_disk_write; fi
  # A system the program cannot start on (Alpine, a very old Linux) keeps what it had.
  if ! "$staged_path" --help >/dev/null; then
    fail "$EXIT_UNAVAILABLE" OSINARA_BOOTSTRAP_PROGRAM_NOT_STARTING \
      "Программа установки не запускается на этой системе" \
      "Нужна Ubuntu 22.04 и новее или Debian 12 и новее. Если система такая, пришлите строку с ошибкой выше: ${ISSUES_URL}"
  fi
  # The record goes first: until the rename it does not match the old program and means nothing.
  printf '%s %s\n' "$RELEASE_VERSION" "$PROGRAM_SHA256" >"${file}.record"
  as_root install -o root -g root -m 0644 "${file}.record" "$RECORD_PATH"
  as_root mv -fT "$staged_path" "$PROGRAM_PATH"
  staged_path=
  say "✓ Программа osinara ${RELEASE_VERSION} установлена"
}

main() {
  explained=no
  staged_path=
  if [ -z "${BASH_VERSION:-}" ]; then
    fail "$EXIT_UNAVAILABLE" OSINARA_BOOTSTRAP_BASH_REQUIRED \
      "Команда установки запущена через sh, а ей нужен bash" \
      "Замените в конце команды sh на bash и вставьте её ещё раз"
  fi
  set -euo pipefail
  trap on_exit EXIT
  trap on_interrupt HUP INT TERM

  if [ "$#" -ne 0 ]; then
    fail "$EXIT_USAGE" OSINARA_BOOTSTRAP_ARGUMENT_INVALID \
      "Команда установки больше не принимает адрес и контрольную сумму: они уже внутри неё" \
      "Запустите её без дополнительных слов: curl -fsSL ${RELEASES_URL}/latest/download/install.sh | bash"
  fi
  require_supported_server
  require_terminal
  require_commands
  find_downloader
  require_administrator

  if ! keep_installed_program; then
    local downloads
    if is_root; then downloads="$ROOT_DOWNLOADS"; else downloads=~/.cache/osinara-install; fi
    mkdir -p -m 0700 "$downloads"
    download_program "${downloads}/osinara-${RELEASE_VERSION}"
    install_program "${downloads}/osinara-${RELEASE_VERSION}"
    rm -rf -- "$downloads"
  fi

  if is_root; then exec "$PROGRAM_PATH" install </dev/tty; fi
  exec sudo "$PROGRAM_PATH" install </dev/tty
}

# In braces, so even this line does nothing until its last character has arrived.
{ main "$@"; }
