#!/bin/bash
# Renders install.sh of one release from bootstrap.sh.
# Arguments: exact output path, stable release version, SHA-256 of that release's osinara-linux-x64.

set -euo pipefail

TEMPLATE="$(dirname "${BASH_SOURCE[0]}")/bootstrap.sh"
readonly TEMPLATE
readonly OUTPUT_PATH="${1:-}"
readonly RELEASE_VERSION="${2:-}"
readonly CLI_SHA256="${3:-}"
if [[ "$#" -ne 3 ]]; then
  printf '%s\n' "OSINARA_BOOTSTRAP_BUILD_ARGUMENTS_INVALID: Ожидаются путь, версия и SHA-256 программы" >&2
  exit 64
fi
if [[ "$OUTPUT_PATH" != /* ]]; then
  printf '%s\n' "OSINARA_BOOTSTRAP_BUILD_OUTPUT_INVALID: Укажите абсолютный путь install.sh" >&2
  exit 64
fi
if [[ ! "$RELEASE_VERSION" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  printf '%s\n' "OSINARA_BOOTSTRAP_BUILD_VERSION_INVALID: Ожидается стабильная версия X.Y.Z" >&2
  exit 64
fi
if [[ ! "$CLI_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
  printf '%s\n' "OSINARA_BOOTSTRAP_BUILD_SHA256_INVALID: Ожидается SHA-256 из 64 строчных hex-символов" >&2
  exit 64
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/osinara-bootstrap-build.XXXXXX")"
readonly WORK_DIR
trap 'rm -rf -- "$WORK_DIR"' EXIT
readonly RENDERED="${WORK_DIR}/install.sh"

# Both values are checked above and hold no character special to sed.
sed \
  -e "s/^RELEASE_VERSION='@OSINARA_RELEASE_VERSION@'\$/RELEASE_VERSION='${RELEASE_VERSION}'/" \
  -e "s/^PROGRAM_SHA256='@OSINARA_CLI_SHA256@'\$/PROGRAM_SHA256='${CLI_SHA256}'/" \
  "$TEMPLATE" > "$RENDERED"

# A renamed line in the template would leave its placeholder, or lose the value without a trace.
if grep --quiet '@OSINARA_[A-Z0-9_]*@' "$RENDERED" \
  || ! grep --quiet --line-regexp --fixed-strings "RELEASE_VERSION='${RELEASE_VERSION}'" "$RENDERED" \
  || ! grep --quiet --line-regexp --fixed-strings "PROGRAM_SHA256='${CLI_SHA256}'" "$RENDERED"; then
  printf '%s\n' "OSINARA_BOOTSTRAP_BUILD_TEMPLATE_INVALID: Версия или SHA-256 не подставились в bootstrap.sh" >&2
  exit 65
fi
bash -n "$RENDERED"
install -m 0755 "$RENDERED" "$OUTPUT_PATH"
