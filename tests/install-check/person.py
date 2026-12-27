#!/usr/bin/env python3
"""Installs Osinara on the prepared server the way a person does, and checks what they get.

1. The one-line command under an ordinary user, with typing mistakes, on a server without Docker.
2. The SSH session is lost in the middle of the download; the same command continues.
3. "Start" pressed in Telegram makes the person the owner; every check of `osinara doctor` passes.
4. The same command once more changes nothing.

Requires pexpect and the containers of prepare.sh. Usage: person.py WORK_DIR
"""
import re
import subprocess
import sys

import pexpect

WORK = sys.argv[1]
TOKEN = "1234567890:AAGabcdefghijklmnopqrstuvwxyz0123456"
MODEL_KEY = "sk-or-good"
COMMAND = "curl -fsSL https://github.com/nyxandro/osinara/releases/latest/download/install.sh | bash"
EXEC = "docker exec --env NODE_EXTRA_CA_CERTS=/etc/install-check-trust.pem --env TERM=xterm"
QUESTION_SECONDS = 120
WORK_SECONDS = 1200


def on_server(command: str) -> str:
    done = subprocess.run([*EXEC.split(), "check-server", "sh", "-c", command], capture_output=True, text=True)
    if done.returncode != 0:
        raise SystemExit(f"FAILED on the server: {command}\n{done.stdout}{done.stderr}")
    return done.stdout


def start(screen_name: str) -> pexpect.spawn:
    screen = pexpect.spawn(
        f'{EXEC} --interactive --tty --user person --workdir /home/person check-server bash -c "{COMMAND}"',
        encoding="utf8", codec_errors="replace", dimensions=(50, 120), timeout=QUESTION_SECONDS,
    )
    screen.logfile_read = open(f"{WORK}/{screen_name}.screen", "w", encoding="utf8")
    return screen


def answer(screen: pexpect.spawn, question: str, keys: str) -> None:
    screen.expect(question)
    screen.send(f"{keys}\r")


def finish(screen: pexpect.spawn) -> None:
    screen.expect(pexpect.EOF, timeout=WORK_SECONDS)
    screen.close()
    if screen.exitstatus != 0:
        raise SystemExit(f"FAILED: the installer ended with code {screen.exitstatus}")


def first_session() -> None:
    screen = start("1-first-session")
    answer(screen, r"несмотря на это\?[^\r\n]*: ", "да")
    screen.expect(r"Поставить Docker[^\r\n]*: ")
    screen.send("\r")
    screen.timeout = WORK_SECONDS
    answer(screen, r"Токен бота[^\r\n]*: ", "not a token")
    screen.timeout = QUESTION_SECONDS
    answer(screen, r"Токен бота[^\r\n]*: ", TOKEN)
    answer(screen, r"Номер от 1 до 5[^\r\n]*: ", "9")
    answer(screen, r"Номер от 1 до 5[^\r\n]*: ", "1")
    answer(screen, r"ключ OpenRouter[^\r\n]*: ", "sk-or-wrong")
    answer(screen, r"ключ OpenRouter[^\r\n]*: ", MODEL_KEY)
    answer(screen, r"часть названия: ", "claude")
    answer(screen, r"часть названия: ", "1")
    # How long to think is asked only about some models, and the first one of the list changes every week.
    if screen.expect([r"Номер от 1 до \d+[^\r\n]*: ", r"Groq[^\r\n]*: "]) == 0:
        screen.send("\r")
        screen.expect(r"Groq[^\r\n]*: ")
    screen.send("\r")
    answer(screen, r"Домен[^\r\n]*: ", "")
    answer(screen, r"(?s)Начинаем.*?\[1\]: ", "")
    screen.expect(r"Скачиваю Osinara[^\r\n]*МБ", timeout=WORK_SECONDS)
    # What a lost SSH connection sends; `docker exec` does not do it by itself.
    # The bracket keeps the pattern from matching the command that searches for it.
    on_server("pkill -HUP -f '[/]usr/local/bin/osinara install'")
    screen.expect(pexpect.EOF)
    screen.close()


def second_session() -> None:
    screen = start("2-continued")
    answer(screen, r"(?s)Что делаем\?.*?\[1\]: ", "")
    screen.expect(r"start=([A-Za-z0-9_-]+)", timeout=WORK_SECONDS)
    code = screen.match.group(1)
    screen.expect(r"Жду, когда")
    delivered = on_server(f"curl -fsS 'https://api.telegram.org/pressStart?code={code}'")
    if '"status":200' not in delivered:
        raise SystemExit(f"FAILED: the message of the owner was not accepted: {delivered}")
    finish(screen)
    if code in on_server("cat /var/log/osinara-install.log"):
        raise SystemExit("FAILED: the owner's code is in the log")


def installed_server() -> None:
    print(on_server("osinara doctor"))
    log = on_server("cat /var/log/osinara-install.log")
    for secret in (TOKEN, MODEL_KEY):
        if secret in log:
            raise SystemExit("FAILED: a key the person typed is in the log")
    fingerprint = "find /opt/osinara -type f -not -path '*/deploy/*' -exec sha256sum {} + | sort"
    before = on_server(fingerprint)
    finish(start("3-repeated"))
    if on_server(fingerprint) != before:
        raise SystemExit("FAILED: repeating the command changed a finished installation")


def main() -> None:
    for step in (first_session, second_session, installed_server):
        print(f"--- {step.__name__}", flush=True)
        try:
            step()
        except (pexpect.TIMEOUT, pexpect.EOF) as error:
            waited = re.search(r"re\.compile\((.*)\)", str(error))
            raise SystemExit(f"FAILED: the person did not see {waited.group(1) if waited else error}") from None
    print("OK")


if __name__ == "__main__":
    main()
