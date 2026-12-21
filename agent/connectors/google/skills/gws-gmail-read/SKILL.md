---
name: gws-gmail-read
description: "Gmail: Read a message and extract its body or headers."
metadata:
  version: "0.22.5"
  openclaw: "category=productivity;requires=bins:gws"
  cliHelp: "gws gmail +read --help"
---

# gmail +read

> **PREREQUISITE:** Read `../gws-shared/SKILL.md` for auth, global flags, and security rules. If missing, stop and report `AGENT_GOOGLE_WORKSPACE_SKILL_PACKAGE_INVALID`; never generate skills at runtime.

Read a message and extract its body or headers

## Usage

```bash
gws gmail +read --id <ID>
```

## Flags

| Flag | Required | Default | Description |
|------|----------|---------|-------------|
| `--id` | ✓ | - | The Gmail message ID to read |
| `--headers` | - | - | Include headers (From, To, Subject, Date) in the output |
| `--format` | - | text | Output format (text, json) |
| `--html` | - | - | Return HTML body instead of plain text |
| `--dry-run` | - | - | Show the request that would be sent without executing it |

## Examples

```bash
gws gmail +read --id 18f1a2b3c4d
gws gmail +read --id 18f1a2b3c4d --headers
gws gmail +read --id 18f1a2b3c4d --format json
```

## Tips

- Converts HTML-only messages to plain text automatically.
- Handles multipart/alternative and base64 decoding.

## See Also

- [gws-shared](../gws-shared/SKILL.md) - Global flags and auth
- [gws-gmail](../gws-gmail/SKILL.md) - All send, read, and manage email commands

## Saving a letter's file

`+read` returns the text only. To save a file the letter carries into the workspace:

1. Find its `attachmentId` and file name in the message parts:
   `["gmail","users","messages","get","--params","{\"userId\":\"me\",\"id\":\"MESSAGE_ID\",\"format\":\"full\"}"]`
   (each part with a `filename` has `body.attachmentId`).
2. Save it with `execute_google_workspace`, giving `saveTo` a new file of the workspace:
   `{"argv":["gmail","users","messages","attachments","get","--params","{\"userId\":\"me\",\"messageId\":\"MESSAGE_ID\",\"id\":\"ATTACHMENT_ID\"}"],"saveTo":"/workspace/personal/inbox/FILE_NAME"}`.
   You get the path and the size, not the content; read the file with the `pdf`, `docx` or `xlsx` skill.

A file larger than about 7 MB cannot be saved: tell the person to download it themselves.
