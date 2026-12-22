---
name: gws-gmail-triage
description: "Gmail: Show unread inbox summary (sender, subject, date)."
metadata:
  version: "0.22.5"
  openclaw: "category=productivity;requires=bins:gws"
  cliHelp: "gws gmail +triage --help"
---

# gmail +triage

> **PREREQUISITE:** Read `../gws-shared/SKILL.md` for auth, global flags, and security rules. If missing, stop and report `AGENT_GOOGLE_WORKSPACE_SKILL_PACKAGE_INVALID`; never generate skills at runtime.

Show unread inbox summary (sender, subject, date)

## Usage

Call `execute_google_workspace`:

```json
{"argv":["gmail","+triage"]}
```

## Flags

| Flag | Required | Default | Description |
|------|----------|---------|-------------|
| `--max` | - | 20 | Maximum messages to show (default: 20) |
| `--query` | - | - | Gmail search query (default: is:unread) |
| `--labels` | - | - | Include label names in output |

## Examples

```json
{"argv":["gmail","+triage","--max","5","--query","from:boss"]}
{"argv":["gmail","+triage","--max","10","--labels"]}
{"argv":["gmail","+triage","--labels"]}
```

## Letters since a known moment

Gmail reads a date in `after:` and `before:` as midnight Pacific time, about 11:00 in Moscow. So
`after:2026/12/21` misses the letters that came that morning, and a date with a clock time, such as
`after:2026/12/21/1215`, finds nothing. This holds for every Gmail search, `users messages list` included.

Take the day before the moment, however long ago it was, and skip by `date` what you have already seen. For
letters since the morning of December 21, or since any hour of that day:

```json
{"argv":["gmail","+triage","--max","20","--query","from:support.example.com after:2026/12/20"]}
```

For an exact moment `after:` takes Unix seconds, `after:1797844500`. Get them from
`date -d '2026-12-21 12:15 +0300' +%s` in Bash, never in your head.

## Tips

- Read-only - never modifies your mailbox.
- Defaults to table output format.

## See Also

- [gws-shared](../gws-shared/SKILL.md) - Global flags and auth
- [gws-gmail](../gws-gmail/SKILL.md) - All send, read, and manage email commands
