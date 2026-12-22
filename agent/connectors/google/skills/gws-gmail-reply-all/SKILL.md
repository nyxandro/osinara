---
name: gws-gmail-reply-all
description: "Gmail: Reply-all to a message (handles threading automatically)."
metadata:
  version: "0.22.5"
  openclaw: "category=productivity;requires=bins:gws"
  cliHelp: "gws gmail +reply-all --help"
---

# gmail +reply-all

> **PREREQUISITE:** Read `../gws-shared/SKILL.md` for auth, global flags, and security rules. If missing, stop and report `AGENT_GOOGLE_WORKSPACE_SKILL_PACKAGE_INVALID`; never generate skills at runtime.

Reply-all to a message (handles threading automatically)

## Usage

```bash
gws gmail +reply-all --message-id <ID> --body <TEXT>
```

## Flags

| Flag | Required | Default | Description |
|------|----------|---------|-------------|
| `--message-id` | ✓ | - | Gmail message ID to reply to |
| `--body` | ✓ | - | Reply body (plain text, or HTML with --html) |
| `--from` | - | - | Sender address (for send-as/alias; omit to use account default) |
| `--to` | - | - | Additional To email address(es), comma-separated |
| `--cc` | - | - | CC email address(es), comma-separated |
| `--bcc` | - | - | BCC email address(es), comma-separated |
| `--html` | - | - | Treat --body as HTML content (default is plain text) |
| `--dry-run` | - | - | Show the request that would be sent without executing it |
| `--draft` | - | - | Save as draft instead of sending |
| `--remove` | - | - | Exclude recipients from the outgoing reply (comma-separated emails) |

## Examples

```bash
gws gmail +reply-all --message-id 18f1a2b3c4d --body 'Sounds good to me!'
gws gmail +reply-all --message-id 18f1a2b3c4d --body 'Updated' --remove bob@example.com
gws gmail +reply-all --message-id 18f1a2b3c4d --body 'Adding Carol' --cc carol@example.com
gws gmail +reply-all --message-id 18f1a2b3c4d --body '<i>Noted</i>' --html
gws gmail +reply-all --message-id 18f1a2b3c4d --body 'Draft reply' --draft
```

## Tips

- Replies to the sender and all original To/CC recipients.
- Use --to to add extra recipients to the To field.
- Use --cc to add new CC recipients.
- Use --bcc for recipients who should not be visible to others.
- Use --remove to exclude recipients from the outgoing reply, including the sender or Reply-To target.
- The command fails if no To recipient remains after exclusions and --to additions.
- Attach files of the workspace with `-a` and the file's path, such as `/workspace/personal/act.docx`; repeat `-a` for each file, up to 10 files and 25 MB together. A document you prepared yourself goes to the person for approval before you send it; files the person gave you for the matter need none.
- With --html, the quoted block uses Gmail's gmail_quote CSS classes and preserves HTML formatting. Use fragment tags (<p>, <b>, <a>, etc.) - no <html>/<body> wrapper needed.
- With --html, inline images in the quoted message are preserved via cid: references.
- Use --draft to save the reply as a draft instead of sending it immediately.
- A letter that matters (you judge which: a claim, an application, documents, personal data, anything official) goes through a draft, since a sent letter cannot be taken back. Save it with `--draft`, read the result and the text check under it; if something is wrong, save a corrected draft and delete the old one with `gmail users drafts delete`. Then send exactly that draft by its `id`: `{"argv":["gmail","users","drafts","send","--params","{\"userId\":\"me\"}","--json","{\"id\":\"DRAFT_ID\"}"]}`. A draft does not replace the person's approval of a document you prepared yourself. Any other letter goes out at once.

## See Also

- [gws-shared](../gws-shared/SKILL.md) - Global flags and auth
- [gws-gmail](../gws-gmail/SKILL.md) - All send, read, and manage email commands
