---
name: gws-gmail-send
description: "Gmail: Send an email."
metadata:
  version: "0.22.5"
  openclaw: "category=productivity;requires=bins:gws"
  cliHelp: "gws gmail +send --help"
---

# gmail +send

> **PREREQUISITE:** Read `../gws-shared/SKILL.md` for auth, global flags, and security rules. If missing, stop and report `AGENT_GOOGLE_WORKSPACE_SKILL_PACKAGE_INVALID`; never generate skills at runtime.

Send an email

## Usage

```bash
gws gmail +send --to <EMAILS> --subject <SUBJECT> --body <TEXT>
```

## Flags

| Flag | Required | Default | Description |
|------|----------|---------|-------------|
| `--to` | ✓ | - | Recipient email address(es), comma-separated |
| `--subject` | ✓ | - | Email subject |
| `--body` | ✓ | - | Email body (plain text, or HTML with --html) |
| `--from` | - | - | Sender address (for send-as/alias; omit to use account default) |
| `--cc` | - | - | CC email address(es), comma-separated |
| `--bcc` | - | - | BCC email address(es), comma-separated |
| `--html` | - | - | Treat --body as HTML content (default is plain text) |
| `--dry-run` | - | - | Show the request that would be sent without executing it |
| `--draft` | - | - | Save as draft instead of sending |

## Examples

```bash
gws gmail +send --to alice@example.com --subject 'Hello' --body 'Hi Alice!'
gws gmail +send --to alice@example.com --subject 'Hello' --body 'Hi!' --cc bob@example.com
gws gmail +send --to alice@example.com --subject 'Hello' --body '<b>Bold</b> text' --html
gws gmail +send --to alice@example.com --subject 'Hello' --body 'Hi!' --from alias@example.com
gws gmail +send --to alice@example.com --subject 'Hello' --body 'Hi!' --draft
gws gmail +send --to alice@example.com --subject 'Act' --body 'The act is attached' -a /workspace/personal/act.docx
```

## Tips

- Handles RFC 5322 formatting, MIME encoding, and base64 automatically.
- Use --from to send from a configured send-as alias instead of your primary address.
- Attach files of the workspace with `-a` and the file's path, such as `/workspace/personal/act.docx`; repeat `-a` for each file, up to 10 files and 25 MB together. A document you prepared yourself goes to the person for approval before you send it; files the person gave you for the matter need none.
- With --html, use fragment tags (<p>, <b>, <a>, <br>, etc.) - no <html>/<body> wrapper needed.
- Use --draft to save the message as a draft instead of sending it immediately.
- A letter that matters (you judge which: a claim, an application, documents, personal data, anything official) goes through a draft, since a sent letter cannot be taken back. Save it with `--draft`, read the result and the text check under it; if something is wrong, save a corrected draft and delete the old one with `gmail users drafts delete`. Then send exactly that draft by its `id`: `{"argv":["gmail","users","drafts","send","--params","{\"userId\":\"me\"}","--json","{\"id\":\"DRAFT_ID\"}"]}`. A draft does not replace the person's approval of a document you prepared yourself. Any other letter goes out at once.

> [!CAUTION]
> This is a **write** command. Send a letter once, on the person's request or within a long task they set; it runs at once, without a confirmation card.

## See Also

- [gws-shared](../gws-shared/SKILL.md) - Global flags and auth
- [gws-gmail](../gws-gmail/SKILL.md) - All send, read, and manage email commands
