# Email MCP Tools

`@miguelarios/email-mcp` — IMAP/SMTP email server with 19 tools.

> Definitions are pulled directly from `packages/email-mcp/src/tools/emailTools.ts`. Output shapes from `packages/email-mcp/src/tools/emailSchemas.ts` and `packages/email-mcp/src/services/ImapService.ts`; resources from `packages/email-mcp/src/resources/imapResources.ts`.

> All results carry validated `structuredContent` matching the tool's advertised `outputSchema`, with the same JSON serialized into a text block for clients that do not read structured output. Errors are returned as `isError: true` with a `{ error, message, retryable }` body.

## search_emails

Search and list emails in a folder. Returns email summaries with configurable sorting (default: date descending). All filters combine with AND logic. Use the dedicated fields (`subject`, `from`, `to`, etc.) for most searches.

**Sorting** uses the server's own `SORT` command (RFC 5256) where the server advertises it: the whole result set is ordered server-side, only the requested page's envelopes are fetched, and pagination is exact at any size. Without `SORT` — or if the server rejects the command — the result set is fetched and sorted here instead, and the old caveat applies: **for result sets >1000, non-date sort fields are approximate (sorted within page only)**.

Server-side ordering is not byte-identical to the client-side fallback, because RFC 5256 defines the keys differently: `SUBJECT` sorts on the *base* subject, with `Re:`/`Fwd:` prefixes stripped, and `FROM` sorts on the sender's mailbox address, where the fallback prefers the display name.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `folder` | string | | IMAP folder path. Defaults to `INBOX`. |
| `subject` | string | | Search subject line. Multiple words are ANDed. Use `-term` to exclude. Use quotes for exact phrase: `"weekly report"`. |
| `from` | string | | Match sender name or email address (substring match). |
| `to` | string | | Match recipient name or email address (substring match). |
| `cc` | string | | Match CC recipient (substring match). |
| `bcc` | string | | Match BCC recipient (substring match). |
| `body` | string | | Search body text. Multiple words are ANDed. Use `-term` to exclude. Use quotes for exact phrase: `"project update"`. |
| `hasWords` | string | | Search all message content (headers + body, IMAP TEXT). Multiple words are ANDed. Use quotes for exact phrase. Use `-term` for exclusion. Examples: `budget`, `report -draft`, `"quarterly report"`. |
| `since` | string | | Emails on or after this date (YYYY-MM-DD). |
| `before` | string | | Emails before this date (YYYY-MM-DD). |
| `unread` | boolean | | Filter by unread status. `true` matches unread only, `false` matches read only. Omit to match both — do not send `false` to mean "any". |
| `flagged` | boolean | | Filter by flagged/starred status. `true` matches flagged only, `false` matches unflagged only. Omit to match both — do not send `false` to mean "any". |
| `hasAttachment` | boolean | | `true` matches emails with attachments. `false` is not a filter (IMAP cannot express it) and matches both. Omit to match both. |
| `tags` | string[] | | Filter by IMAP keyword flags. |
| `limit` | number | | Max results to return. Defaults to 50. |
| `offset` | number | | Number of results to skip for pagination. Defaults to 0. |
| `sortBy` | `"date"` \| `"from"` \| `"subject"` | | Sort field. Defaults to `date`. |
| `sortOrder` | `"asc"` \| `"desc"` | | Sort direction. Defaults to `desc` (newest first for date). |

**Output**

```ts
{
  emails: EmailSummary[];
  count: number;
}
```

See [Email shapes](#email-shapes) below.

## get_email

Fetch a full email by UID including headers, body, and attachment metadata. Calendar invitations (`text/calendar` parts, even inline ones without a filename) are surfaced in `calendarParts` with their iTIP method and decoded iCalendar content. Returns body as markdown by default for token efficiency. Use `format='html'` or `format='text'` for raw content.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `folder` | string | | IMAP folder containing the email. Defaults to `INBOX`. |
| `uid` | number | yes | The UID of the email to fetch. |
| `format` | `"markdown"` \| `"html"` \| `"text"` | | Body format to return. `markdown` (default) converts HTML to clean markdown for token efficiency. `html` returns raw HTML. `text` returns plain text only. |

**Output**

`EmailFull` — see [Email shapes](#email-shapes) below. Body field depends on `format`:
- `markdown` → `markdownBody` populated, `htmlBody` and `textBody` removed.
- `html` → `htmlBody` populated, `textBody` removed.
- `text` → `textBody` populated, `htmlBody` removed.

Calendar parts are detected from the message structure regardless of content disposition, so invitations delivered inline (no filename, no `Content-Disposition: attachment`) still count toward `hasAttachments`, appear in `attachments` (with a synthetic `attachment-<n>` filename when the part has none), and are listed in `calendarParts`. Decoded iCalendar text is inlined up to 256 KiB; larger parts set `truncated: true` and can be fetched via `download_attachment` with the part's `partId`.

## get_thread

Fetch the whole conversation a message belongs to, oldest first. Given *any* message in a thread — the root or any reply — this returns every message in it that the searched folders hold.

Returns summaries, not bodies; use [`get_email`](#get_email) for the text of any one message.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `folder` | string | | IMAP folder holding the message to start from. Defaults to `INBOX`. |
| `uid` | number | yes | UID of any message in the thread — the root or any reply. |
| `folders` | string[] | | Folders to search for thread members. Defaults to the message's folder **plus the account's Sent folder**. Pass this to search an archive as well. An empty array is rejected with `INVALID_INPUT`. |

**How the thread is assembled**

1. **Server-side thread id, where there is one.** A server advertising `OBJECTID` or `X-GM-EXT-1` assigns every message a thread id and answers a search on it with the whole conversation. That is authoritative, and it catches replies whose `References` chain was mangled in transit.
2. **Otherwise, the `References` chain — and `In-Reply-To`.** RFC 5322 §3.6.4 has every reply carry the root's `Message-ID` in its `References`, so one search for messages that either *are* the root or *cite* it returns the thread. `In-Reply-To` is read and searched alongside it, because plenty of mailers send a reply carrying only that header: without it such a reply is missing from the thread, and anchoring on one would make it its own root and lose every ancestor. `References` wins where both are present, since its first entry is the true root. Headers are unfolded before parsing — a long `References` runs across continuation lines, and a chain split mid-header would otherwise lose every id after the first.

RFC 5256's `THREAD` command would be a third option, but imapflow exposes no way to issue it.

Sent is searched by default because a conversation with your own replies missing from it is not the conversation. A folder that cannot be **opened** is skipped rather than failing the call — a partial thread is more use than none. Only the select is forgiving: a failure in the search or the fetch propagates, so a server that rejects the search never comes back as an empty conversation. The same message filed in two folders is de-duplicated by `Message-ID`.

**Output**

```json
{
  "rootMessageId": "<root@example.com>",
  "count": 3,
  "messages": [{ "folder": "INBOX", "uid": 1, "...": "EmailSummary fields" }]
}
```

`rootMessageId` is the first entry of the anchor's `References` chain, or the anchor's own `Message-ID` when it starts the thread, or `null` when it carries neither. `messages` are `EmailSummary` objects (see [Email shapes](#email-shapes)) each tagged with the `folder` it was found in, oldest first.

## send_email

Compose and send an email, or save it as a draft. Supports replies with automatic threading — when `replyToUid` is provided, the tool fetches the original email and sets correct `In-Reply-To`/`References` headers and `Re:` subject prefix automatically. Set `saveToDrafts` to true to save to the Drafts folder instead of sending. Sent emails are automatically copied to the Sent folder. Callers may optionally set a visible `From` address, but only when it is explicitly allowed by server configuration.

> **Asks for confirmation.** Only when actually sending — `saveToDrafts: true` is not gated. The client prompts the user before the operation runs; declining returns an error and changes nothing. Set `PIM_MCP_CONFIRM=off` to skip.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `to` | string[] | unless replying | Recipient email addresses. Required for a new email. When `replyToUid` is set and this is omitted, defaults to the original's sender — see [Reply recipients](#reply-recipients) — or, with `replyAll`, to everyone on the original. Giving it explicitly overrides the derived list. |
| `cc` | string[] | | CC email addresses. Under `replyAll`, omitting this derives the CC list from the original; giving it overrides that list. |
| `bcc` | string[] | | BCC email addresses. Under `replyAll`, omitting this carries over the original's BCC when there is one to carry. |
| `subject` | string | | Email subject line. Required for new emails. When `replyToUid` is set and subject is omitted, automatically uses `Re: <original subject>`. When provided explicitly, used as-is. |
| `markdown` | string | | Body in Markdown: bullets, numbered lists, bold, italics, links, headings, tables. Sent as both an HTML part rendered from it and a plain-text part holding the Markdown as written. Cannot be combined with `text` or `html`. See [Formatted bodies](#formatted-bodies). |
| `text` | string | | Plain text body, sent exactly as given. Markdown here is not rendered. |
| `html` | string | | HTML body. |
| `attachments` | `{ filename: string, path?: string, content?: string, encoding?: "base64" \| "utf8", contentType?: string }[]` | | File attachments. Use `content` for inline content. `path` (attach a file from disk) is **disabled unless the `EMAIL_ATTACHMENT_DIR` env var is set**, and only files resolving inside that directory are allowed. See [Attachments](#attachments). |
| `replyToUid` | number | | UID of the email to reply to. When set, the tool automatically fetches the original email's `Message-ID` and `References` chain, sets `In-Reply-To` and `References` headers, and prepends `Re:` to the subject if not already present. The reply will appear threaded in all email clients. |
| `replyToFolder` | string | | IMAP folder containing the email referenced by `replyToUid`. Defaults to `INBOX`. |
| `replyAll` | boolean | | Reply to everyone on the original rather than only its sender. Requires `replyToUid`. See [Reply-all recipients](#reply-all-recipients). Defaults to false. |
| `quoteOriginal` | boolean | | Append the conventional quoted original below the new body when replying. Defaults to **true**. See [Quoting the original](#quoting-the-original). |
| `saveToDrafts` | boolean | | When true, saves the composed email to the Drafts folder instead of sending it. The draft will appear in any email client and can be edited there. Defaults to false. |
| `from` | string | | Optional visible From address. Must be either `SMTP_USER` or listed in `SMTP_ALLOWED_FROM`; anything else is rejected. SMTP envelope delivery still uses the account sender, so the address should share a domain with `SMTP_USER` — see the deliverability note below. |
| `fromName` | string | | Optional visible display name for the From header. Useful when multiple agents share one allowed sender address. |

**Output**

When `saveToDrafts: true`:
```json
{ "status": "draft", "uid": <number>, "folder": "<drafts-folder-path>" }
```

When sending (default):
```json
{ "status": "sent", "messageId": "<rfc-822-message-id>", "folder": "<sent-folder-path>", "archiveStatus": "saved" }
```

The client-side copy uses `EMAIL_SENT_FOLDER` when configured, otherwise it discovers `\Sent`. `archiveStatus` is `unconfirmed` if this copy could not be confirmed after SMTP accepted the message. Do not send it again. When `SMTP_AUTO_SENT=true`, the provider handles the copy and the tool omits `archiveStatus`.

Errors with `subject is required when not replying to an existing email` if no subject and no `replyToUid`.

Errors with `to is required` when neither `to` nor `replyToUid` is given, and with `replyAll requires replyToUid` when `replyAll` is set without one.

**Attachments**

Each entry in `attachments`:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `filename` | string | yes | Attachment filename. |
| `path` | string | | File path to attach. Disabled unless the server has `EMAIL_ATTACHMENT_DIR` set to an allowed directory; the resolved path must be inside it. Use `content` instead if unavailable. |
| `content` | string | | Content to attach, as a string. |
| `encoding` | `"base64"` \| `"utf8"` | | How to read `content`. Use `base64` to attach binary — a PDF or image, or an attachment fetched with `download_attachment`. Omitted or `utf8` attaches `content` as text, which corrupts binary. Cannot be combined with `path`. |
| `contentType` | string | | MIME type, e.g. `application/pdf`. Defaults to a guess from `filename`, so set it when the filename has no extension or the guess would be wrong. |

`base64` content is checked strictly (line wrapping is tolerated): content that is not valid base64, or `encoding` set with no `content` or alongside `path`, is rejected with `INVALID_INPUT` — before the send confirmation, so no confirmation is spent on a send that cannot happen.

**Reply recipients**

A reply (`replyToUid` set) with no `to` goes to the original's `Reply-To` if it has one, otherwise its `From` — the same author `replyAll` starts from, without the other recipients. When that author is this account — a follow-up to a message in Sent — the reply goes to the original's `To` instead, as a mail client does. If that leaves nobody but this account, the call fails rather than mailing itself; pass `to` explicitly.

**Reply-all recipients**

With `replyAll: true`, recipients are derived from the message `replyToUid` names:

| Field | Derived from |
|-------|--------------|
| `to` | The original's `Reply-To` if it has one, otherwise its `From` — plus everyone on its `To`. |
| `cc` | The original's `Cc`. |
| `bcc` | The original's `Bcc`, when it has one. |

`Reply-To` *replaces* `From` rather than joining it; RFC 5322 §3.6.2 makes that header the author's statement of where replies belong, which matters for mailing lists.

Every address this account owns — `IMAP_USER`, `SMTP_USER`, and anything in `SMTP_ALLOWED_FROM` — is dropped, so the reply is not addressed back to the sender. An address appearing in more than one header is kept once, at the strongest position it held (`To` outranks `Cc`). If every `To` address was the account's own, the derived `Cc` list is promoted to `To` rather than sending a message with an empty `To` header. When nothing is left at all, the call fails rather than sending a reply to nobody.

**A received message carries no `Bcc`**, so there is normally nothing to carry over. A message read back out of `Sent` or `Drafts` does carry one, and those recipients are included — still blind, as `Bcc` always is. This is the case issue #30 calls out: replying-all to your own sent mail should not silently narrow the thread.

An explicit `to`, `cc` or `bcc` overrides the corresponding derived list, field by field rather than all-or-nothing — "reply to everyone, but send it to Ada" is a real request. The nobody-but-us failure is judged on what is left *after* those overrides, so supplying `to` is always enough.

The original is fetched *before* the send confirmation, so the prompt names the derived recipients. The caller sees who the mail is going to before agreeing to send it.

**Quoting the original**

When `replyToUid` is set, the reply carries the quoted original below the new body, the way a mail client writes it. Set `quoteOriginal: false` for a bare reply.

The attribution line is `On <date>, <Name> <address> wrote:`, falling back to the bare address when the sender has no display name, and dropping the date clause when the original has no `Date` header.

The quote itself matches whichever body the reply uses:

| Reply body | Quote |
|---|---|
| `text` | `>`-prefixed original, blank line separating it from the new body. |
| `html` | `<blockquote type="cite">` containing the original. |
| both | Both, so the two parts say the same thing. |
| neither | The text quote alone — an empty reply has nothing else to carry. |

Prefixing follows RFC 3676 §4.5: a line that is already quoted gains a level (`> x` becomes `>> x`) rather than an indent, so nesting depth survives each round through a thread. A blank line becomes a bare `>`, not `"> "`, so the quote carries no trailing whitespace.

**The original's HTML is sanitised before it is quoted**, through the same allowlist `get_email` uses when rendering to markdown: script and style contents, the document wrapper, tracking pixels, hidden elements and any unlisted tag are dropped. Quoting it verbatim would re-send a sender's markup under your own From to everyone on the reply. An original whose HTML sanitises away to nothing falls back to its text body.

Where the original lacks the matching part, it is converted: HTML becomes markdown for a text quote, and plain text is HTML-escaped into a `<pre>` for an HTML quote. If the original has no body at all, or the conversion fails, the reply goes out unquoted rather than not at all — the quote is a courtesy, not the message.

**Deliverability when using `from`**

`from` sets the visible `From:` header; the SMTP envelope sender remains the authenticated account. DMARC requires
the visible `From:` domain to align with a domain that passed SPF or DKIM, so an allowlisted address on the *same*
domain as `SMTP_USER` delivers normally, while one on a *different* domain is likely to be spam-foldered or rejected
outright when that domain publishes `p=quarantine` or `p=reject`.

If the goal is only to distinguish which agent sent a message, prefer `fromName` — it changes the display name
without touching the address, and carries no deliverability risk.

### Formatted bodies

`text` is sent exactly as given, so Markdown in it arrives as literal `**asterisks**` and `- dashes`. For a formatted email, pass `markdown` instead (on `send_email` and `update_draft`). It becomes a `multipart/alternative` message with two parts:

- **HTML**, rendered from the Markdown: GitHub-flavoured, so bullets, numbered lists, bold, italics, links, headings and tables all work, and a single line break stays a line break, as people write email.
- **Plain text**: the Markdown itself, which already reads as text, for clients that do not show HTML.

`markdown` cannot be combined with `text` or `html`. That is refused as `INVALID_INPUT` before any confirmation is asked. A Markdown reply quotes the original in both parts.

## update_draft

Change an existing draft in place: its recipients, subject, body or attachments. Only the fields given change. The draft keeps its `From`, `Reply-To`, the threading headers (`In-Reply-To`, `References`, so a reply draft stays a reply), its attachments with their charset and disposition, a calendar invitation, a read-receipt request (`Disposition-Notification-To`) and priority headers (`X-Priority`, `Importance`, `Priority`, `Sensitivity`), and the message's flags. Use this rather than `send_email` with `saveToDrafts: true` followed by a permanent `delete_email`, which leaves a duplicate behind if the second call is skipped or declined.

> **No confirmation.** Nothing is sent, and the old draft's content survives in the new one.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `uid` | number | yes | UID of the draft to change. |
| `folder` | string | | IMAP folder containing the draft. Defaults to the server's Drafts folder. A message outside it must carry the `\Draft` flag. |
| `to` | string[] | | New To list, replacing the draft's. Omit to keep it. |
| `cc` | string[] | | New CC list. Omit to keep it; `[]` clears it. |
| `bcc` | string[] | | New BCC list. Omit to keep it; `[]` clears it. Kept in the saved draft so `send_draft` still delivers to it. |
| `subject` | string | | New subject. Omit to keep it. |
| `markdown` | string | | New body in Markdown, giving both an HTML and a plain-text part. Cannot be combined with `text` or `html`. See [Formatted bodies](#formatted-bodies). |
| `text` | string | | New plain text body. |
| `html` | string | | New HTML body. |
| `attachments` | object[] | | New attachments, replacing all of the draft's — same shape as [`send_email`](#send_email). Omit to keep them; `[]` removes them. |

At least one field other than `uid` and `folder` must be given, or the call fails with `INVALID_INPUT` without touching the server.

**A new body replaces the whole body.** Giving `text` alone drops the draft's HTML part, and `html` alone drops its text part, rather than leaving one part saying something the other no longer does. Give both, or `markdown`, to keep a two-part body. When none is given the body is kept as it was: an HTML-only draft stays HTML-only, and inline images keep their `Content-ID`, so `cid:` references in the HTML still resolve.

**How the draft is replaced.** IMAP cannot edit a message, so the new version is saved as a new message and the old one removed. Where the server advertises `REPLACE` (RFC 8508) that is one atomic command. Otherwise the new version is appended first and the old one expunged only after the append succeeded, so a failure at any point leaves the draft, never nothing. Without `UIDPLUS` the only expunge IMAP offers is a plain `EXPUNGE`, which would also purge every other message in the folder already marked `\Deleted`; so when there is any, the old version is left in place and `previousRemoved` is `false`.

The new version gets a fresh `Message-ID` and the current date. Headers a mail client added for its own use (`X-Mozilla-Draft-Info` and the like) are not carried over, and an address group (`team: a@x, b@x;`) is written out as its members.

**A calendar invitation stays an invitation.** A `text/calendar` part with a `METHOD` and no filename is rebuilt as the invitation it was, not re-attached as a file, and it is kept when `attachments` replaces the rest.

A message outside the Drafts folder that is not flagged `\Draft` is refused with `INVALID_INPUT`: rewriting a received message would discard its `Received` and `DKIM-Signature` headers for good.

**Output**

```json
{
  "status": "updated",
  "uid": 58,
  "folder": "Drafts",
  "messageId": "<new-message-id>",
  "previousUid": 41,
  "previousRemoved": true
}
```

`uid` is the new version's UID — the old one no longer names the draft. It comes from the server's `APPENDUID` (`UIDPLUS`), then the folder's new message count, then a search for `messageId`; it is `null` only if all three fail, in which case search for `messageId` to find it.

`previousRemoved: false` means the new version was saved but the old one could not be removed, so the folder holds both. The call still succeeds — retrying it would add a third copy. Delete `previousUid` with `delete_email` instead.

## send_draft

Send an existing email draft from the Drafts folder. Fetches the draft's raw RFC 822 source, sends it via SMTP, copies it to the Sent folder, and removes it from Drafts. The draft must already exist — use `send_email` with `saveToDrafts: true` to create one.

> **Asks for confirmation.** Sending a draft cannot be recalled. The prompt names the draft by UID. The client prompts the user before the operation runs; declining returns an error and changes nothing. Set `PIM_MCP_CONFIRM=off` to skip.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `uid` | number | yes | UID of the draft email in the Drafts folder. |
| `folder` | string | | IMAP folder containing the draft. Defaults to the server's Drafts folder. |

**Output**

```json
{ "status": "sent", "messageId": "<rfc-822-message-id>", "folder": "<sent-folder-path>", "archiveStatus": "saved" }
```

The copy follows the same [Sent folder and archive status rules](#send_email) as `send_email`.

Errors with `Draft has no recipients — cannot send` if the draft is missing `To`/`Cc`/`Bcc`. The `Bcc` header is stripped from the transmitted copy (its recipients still receive it) but kept in the copy filed in Sent. The draft is then deleted permanently from its folder, not moved to Trash.

## forward_email

Forward an existing message to new recipients, with an optional note above it.

> **Asks for confirmation.** Only when actually sending — `saveToDrafts: true` is not gated. The prompt names the original's subject and every recipient. Declining returns an error and changes nothing. Set `PIM_MCP_CONFIRM=off` to skip.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `folder` | string | | IMAP folder containing the message to forward. Defaults to `INBOX`. |
| `uid` | number | yes | UID of the message to forward. |
| `to` | string[] | yes | Recipient addresses. Must be non-empty. |
| `cc` | string[] | | CC addresses. |
| `bcc` | string[] | | BCC addresses. |
| `note` | string | | Optional text placed above the forwarded message, where a covering note goes. Line breaks are preserved in both the text and HTML parts. |
| `subject` | string | | Subject line. Defaults to `Fwd: <original subject>`, and is not prefixed again when the original is already a forward. |
| `includeAttachments` | boolean | | Re-attach the original's attachments. Defaults to **true**. Set `false` to forward the text alone — worth doing for a message with large attachments, since the bytes are pulled from IMAP and pushed back out over SMTP. |
| `saveToDrafts` | boolean | | Save to Drafts instead of sending, so it can be edited in a mail client first. Defaults to false. |
| `from` | string | | Visible From address. Must be `SMTP_USER` or in `SMTP_ALLOWED_FROM`. |
| `fromName` | string | | Visible display name for the From header. |

The body is reproduced under the conventional header block:

```
---------- Forwarded message ----------
From: Ada Lovelace <ada@example.com>
Date: 2026-03-04T12:00:00.000Z
Subject: Q3 numbers
To: user@example.com, Bob <bob@example.com>
Cc: cara@example.com

Numbers attached.
```

Lines the original does not have are omitted rather than left blank. An HTML part is emitted only when the original had HTML; an HTML-only original is rendered to markdown for the text part, so both parts say the same thing.

**A forward starts a new thread** — no `In-Reply-To`, no `References`. Threading it under the original would file it into a conversation the new recipients were never part of.

**Attachments** go IMAP → SMTP without passing through a tool result, so the `EMAIL_MAX_INLINE_BYTES` ceiling (which exists to keep payloads out of the model's context) deliberately does not apply. `includeAttachments: false` is the control for a message with large attachments.

**Output**

Same shape as [`send_email`](#send_email): `{ "status": "sent", ... }`, or `{ "status": "draft", ... }` with `saveToDrafts`.

## move_email

Move emails to a different IMAP folder: the ones named by `uids`, or every one matching a `query`. See [Bulk actions by query](#bulk-actions-by-query).

> **Asks for confirmation** only for a `query`: when it matches more than `EMAIL_BULK_CONFIRM_ABOVE` messages (default 50), and always when the destination is Trash. The prompt names the count. Explicit `uids` are never gated. Set `PIM_MCP_CONFIRM=off` to skip.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `folder` | string | | Source IMAP folder. Defaults to `INBOX`. |
| `uids` | number[] | one of | UIDs of emails to move. |
| `query` | object | one of | Search filters selecting the emails to move. |
| `dryRun` | boolean | | With `query`: report the matches without moving anything. |
| `destination` | string | yes | Destination folder path. |

Giving both `uids` and `query`, or neither, an empty `uids`, or (with `query`) a `destination` equal to `folder`, is rejected with `INVALID_INPUT`.

**Output**

```json
{ "status": "moved", "uids": [<uid>, ...], "count": <n>, "destination": "<folder>" }
```

With `dryRun`, the [dry-run result](#bulk-actions-by-query) instead.

## copy_email

Copy one or more emails into another IMAP folder, leaving the originals where they are. Use [`move_email`](#move_email) to relocate them instead.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `folder` | string | | Source IMAP folder. Defaults to `INBOX`. |
| `uids` | number[] | yes | UIDs of emails to copy. They remain in the source folder. |
| `destination` | string | yes | Destination folder path. It must already exist — `create_folder` first if not. |

An empty `uids`, or a `destination` equal to `folder`, is rejected with `INVALID_INPUT` before a connection is opened. A destination that does not exist is reported as `FOLDER_NOT_FOUND`, and any other refusal as `OPERATION_FAILED`, never as a successful copy. `move_email` behaves the same way. A self-copy is legal IMAP and duplicates every message in place, which is not what "copy to a folder" means.

**Output**

```json
{
  "status": "copied",
  "uids": [<source-uid>, ...],
  "destination": "<folder>",
  "copied": [{ "uid": <source-uid>, "destinationUid": <new-uid> }, ...]
}
```

`copied` pairs each source UID with the UID its copy took in the destination. It comes from the server's UIDPLUS `COPYUID` response, so it is absent on a server without that extension — the copy still happened, there is just no way to learn the new UIDs short of re-searching the destination.

## mark_email

Set or unset flags on emails: the ones named by `uids`, or every one matching a `query`. Common flags: `\Seen` (read), `\Flagged` (starred). See [Bulk actions by query](#bulk-actions-by-query).

> **Asks for confirmation** only for a `query` that matches more than `EMAIL_BULK_CONFIRM_ABOVE` messages (default 50). The prompt names the count. Set `PIM_MCP_CONFIRM=off` to skip.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `folder` | string | | IMAP folder. Defaults to `INBOX`. |
| `uids` | number[] | one of | UIDs of emails to modify. |
| `query` | object | one of | Search filters selecting the emails to modify. |
| `dryRun` | boolean | | With `query`: report the matches without changing anything. |
| `flags` | string[] | yes | Flags to set/unset (e.g., `\Seen`, `\Flagged`). |
| `action` | `"add"` \| `"remove"` | | Whether to add or remove the flags. Defaults to `add`. |

Giving both `uids` and `query`, or neither, an empty `uids`, or an empty `flags`, is rejected with `INVALID_INPUT`.

**Output**

```json
{ "status": "updated", "uids": [<uid>, ...], "count": <n>, "flags": [...], "action": "add" | "remove" }
```

With `dryRun`, the [dry-run result](#bulk-actions-by-query) instead.

## archive_email

Mark emails read and move them to the archive folder in one call: the ones named by `uids`, or every one matching a `query`.

The archive is the folder the server marks with the `\Archive` special-use flag (RFC 6154). A folder that is merely *named* Archive is not used — a name is not proof that the server or your mail client treats it as the archive — so an account without the flag gets `FOLDER_NOT_FOUND`; use `mark_email` and `move_email` there instead. `\Seen` is set before the move, so a message never sits in the archive unread; if the move then fails, the messages stay where they were, marked read.

> **Asks for confirmation** only for a `query` that matches more than `EMAIL_BULK_CONFIRM_ABOVE` messages (default 50). Set `PIM_MCP_CONFIRM=off` to skip.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `folder` | string | | Source IMAP folder. Defaults to `INBOX`. Archiving from the archive folder itself is rejected. |
| `uids` | number[] | one of | UIDs of emails to archive. |
| `query` | object | one of | Search filters selecting the emails to archive. |
| `dryRun` | boolean | | With `query`: report the matches without changing anything. |

**Output**

```json
{ "status": "archived", "uids": [<uid>, ...], "count": <n>, "destination": "<archive folder>" }
```

## Bulk actions by query

`move_email`, `mark_email` and `archive_email` take either `uids` or `query`. `query` is an object of the same filters as [`search_emails`](#search_emails) — `from`, `to`, `cc`, `bcc`, `subject`, `body`, `hasWords`, `since`, `before`, `unread`, `flagged`, `hasAttachment`, `tags` — combined with AND, so a query tried out with `search_emails` selects the same messages. Paging and sorting fields do not apply: the action covers every match. An unknown filter is rejected, and so is a query with no filter in it (`{}`, blank strings, `hasAttachment: false`), since that would select the whole folder.

```json
{ "query": { "from": "news@shop.example", "before": "2026-11-01" }, "dryRun": true }
```

`dryRun: true` changes nothing and returns:

```json
{
  "status": "dry_run",
  "folder": "INBOX",
  "matched": 240,
  "sample": [<email summary>, ...],
  "wouldConfirm": true
}
```

`sample` holds the ten newest matches. `wouldConfirm` says whether the real call will stop to ask the user.

A query that matches more than `EMAIL_BULK_CONFIRM_ABOVE` messages asks the user first, with the count in the prompt (`0` asks for every query that matches anything; an unparseable value keeps the default of 50). A query that matches nothing returns `count: 0` without writing or asking. The query runs again when a confirmed call comes back, so mail that arrived in between is included.

Large selections are sent to the server in several commands, with consecutive UIDs written as ranges, so a query matching thousands of messages stays under server line-length limits.

## delete_email

Delete one or more emails. Moves to Trash by default, or permanently deletes if specified.

> **Asks for confirmation.** Only when `permanent` is `true` — a move to Trash is not gated. The prompt names the message count and folder. The client prompts the user before the operation runs; declining returns an error and changes nothing. Set `PIM_MCP_CONFIRM=off` to skip.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `folder` | string | | IMAP folder. Defaults to `INBOX`. |
| `uids` | number[] | yes | UIDs of emails to delete. |
| `permanent` | boolean | | If true, permanently delete instead of moving to Trash. Defaults to false. |

An empty `uids` is rejected with `INVALID_INPUT` before anything is asked.

**Output**

```json
{ "status": "moved_to_trash" | "permanently_deleted", "uids": [<uid>, ...] }
```

## list_folders

List all IMAP folders with their paths and special-use flags (Inbox, Sent, Trash, etc.).

*No parameters.*

**Output**

```ts
{
  folders: Array<{
    path: string;
    specialUse?: string;   // e.g. "\\Sent", "\\Drafts", "\\Trash"
    delimiter: string;     // hierarchy separator, usually "/" or "."
  }>;
}
```

## create_folder

Create a new IMAP folder.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | yes | Folder path to create (e.g., `Projects/Work`). |

**Output**

```json
{ "status": "created", "path": "<folder-path>" }
```

## rename_folder

Rename an IMAP folder, or move it in the hierarchy by giving a `newPath` under a different parent. Child folders move with it.

Renaming `INBOX` is special-cased by IMAP (RFC 3501 §6.3.5): the server moves `INBOX`'s messages into the new folder and leaves an empty `INBOX` behind, and `INBOX`'s children do not follow.

The server may normalise the path it reports back — a different hierarchy delimiter, or a personal-namespace prefix — so use the returned `newPath` rather than assuming the requested one.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | yes | Existing folder path to rename (e.g., `Projects/Work`). |
| `newPath` | string | yes | New folder path. A path under a different parent moves the folder there, creating the parent only if the server does so implicitly — call `create_folder` first if it does not. |

A blank `path` or `newPath`, or a `newPath` equal to `path`, is rejected with `INVALID_INPUT` before a connection is opened.

**Output**

```json
{ "status": "renamed", "path": "<old-path>", "newPath": "<new-path>" }
```

## delete_folder

Delete an IMAP folder and every message in it. **Irreversible** — the messages are not moved to Trash.

> **Asks for confirmation.** The prompt names the folder and how many messages it holds (read via `STATUS` when the prompt is built; omitted if the server will not report a count). Declining returns an error and changes nothing. Set `PIM_MCP_CONFIRM=off` to skip.

`INBOX` cannot be deleted (RFC 3501 §6.3.4 reserves it); the request is rejected with `INVALID_INPUT` before anything is asked or connected. Whether a folder with sub-folders can be deleted is up to the server — many refuse, so delete or move the children first.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | string | yes | Folder path to delete (e.g., `Projects/Work`). |

**Output**

```json
{ "status": "deleted", "path": "<folder-path>", "messages": 12 }
```

`messages` is the count the folder held when it was deleted. It is absent when the server would not report one — a `\Noselect` hierarchy node has no messages to count — and the delete still proceeds.

## download_attachment

Download a specific attachment from an email. Returns the bytes as an embedded binary resource; structured output carries the filename, content type and size.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `folder` | string | | IMAP folder. Defaults to `INBOX`. |
| `uid` | number | yes | UID of the email containing the attachment. |
| `partId` | string | yes | MIME part ID of the attachment (from `get_email` attachment metadata). |

**Output**

The bytes are returned as an embedded binary resource in `content`:

```ts
{
  type: "resource",
  resource: {
    uri: "imap://<folder>/<uid>/<partId>",
    mimeType: string,
    blob: string,     // base64-encoded
  }
}
```

An attachment larger than the inline ceiling (`EMAIL_MAX_INLINE_BYTES`, default 256 KiB; `0` links everything) is **not embedded**. `content` instead carries a text note and a `resource_link` to the same `imap://` URI, which the client fetches with `resources/read` — see [Resources](#resources).

`structuredContent` carries the metadata only — repeating the base64 there would double the response for large attachments:

```ts
{
  filename: string;
  contentType: string;
  size: number;       // bytes
  uri: string;        // the imap:// URI the bytes are addressable at
  embedded: boolean;  // false when only the link was returned
}
```

## get_email_raw

Export an email as raw .eml (RFC 822 source). Useful for archival or forwarding. The source is returned as an embedded `message/rfc822` resource.

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `folder` | string | | IMAP folder. Defaults to `INBOX`. |
| `uid` | number | yes | UID of the email to export. |

**Output**

The source is returned as an embedded `message/rfc822` resource in `content`, so a multi-megabyte `.eml` is not duplicated in the payload:

```ts
{
  type: "resource",
  resource: {
    uri: "imap://<folder>/<uid>.eml",
    mimeType: "message/rfc822",
    text: string,     // raw RFC 822 source
  }
}
```

As with `download_attachment`, a source larger than `EMAIL_MAX_INLINE_BYTES` comes back as a text note plus a `resource_link` instead of being embedded.

`structuredContent` carries the metadata only:

```ts
{ uid: number; folder: string; size: number; uri: string; embedded: boolean }
```

## get_folder_status

Get total and unread message counts for a folder via IMAP STATUS (single round-trip, no payload).

**Parameters**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `folder` | string | | IMAP folder path. Defaults to `INBOX`. |

**Output**

```json
{ "total": <number>, "unseen": <number> }
```

## Email shapes

`EmailSummary` (returned by `search_emails`; `packages/email-mcp/src/services/ImapService.ts`):

```ts
interface EmailSummary {
  uid: number;
  messageId: string;
  subject: string;
  from: { name?: string; address: string };
  to: Array<{ name?: string; address: string }>;
  date: string;             // ISO 8601
  flags: string[];          // IMAP flags incl. "\Seen", "\Flagged", custom keywords
  hasAttachments: boolean;
}
```

`EmailFull` (returned by `get_email`):

```ts
interface EmailFull extends EmailSummary {
  cc?: Array<{ name?: string; address: string }>;
  replyTo?: Array<{ name?: string; address: string }>;  // present only when the
                                   // message carries a Reply-To header
  bcc?: Array<{ name?: string; address: string }>;      // present only when the
                                   // message carries a Bcc header — in practice
                                   // only for mail this account sent, read back
                                   // from Sent or Drafts
  inReplyTo: string | null;        // Message-ID being replied to
  references: string[];            // full thread chain
  textBody?: string;               // present when format = "text" or "markdown" fallback
  htmlBody?: string;               // present when format = "html"
  markdownBody?: string;           // present when format = "markdown"
  attachments: Array<{
    filename: string;
    contentType: string;
    size: number;                  // bytes
    partId: string;                // pass to download_attachment
  }>;
  calendarParts?: Array<{          // present only when text/calendar parts exist
    partId: string;                // pass to download_attachment
    contentType: string;
    method: string | null;         // iTIP method, uppercased: "REQUEST", "REPLY", "CANCEL"
    filename: string | null;       // null for inline invitations
    size: number;                  // bytes on the wire (transfer-encoded) — differs from
                                   // content.length after decoding (e.g. base64 overhead)
    content?: string;              // decoded iCalendar text (≤ 256 KiB), honoring the
                                   // part's charset parameter
    truncated?: boolean;           // true → content withheld, download instead
  }>;
}
```

## Resources

The `imap://` URIs that `download_attachment` and `get_email_raw` return are registered resource templates, so a client can fetch the bytes itself with `resources/read` — which is how an oversized payload returned as a `resource_link` is retrieved.

| Name | URI template | Contents |
|------|--------------|----------|
| `email-attachment` | `imap://{folder}/{uid}/{partId}` | One attachment's bytes, base64 `blob` under the attachment's own MIME type. Part IDs come from `get_email`'s attachment metadata. |
| `email-source` | `imap://{folder}/{uid}.eml` | A message's raw RFC 822 source, as `message/rfc822` `text`. |

The folder sits in the authority and is percent-encoded whole (`imap://Archive%2F2024/4471/2`), so a hierarchy delimiter in it is not read as a path separator; mailbox case is preserved. These are this server's own URIs, not RFC 5092 IMAP URLs. Neither template has a `list` callback — enumerating every attachment in an account would mean walking every message — so they are discovered through `resources/templates/list`, and entry points are `search_emails` / `get_email`. A malformed URI is rejected with `INVALID_INPUT`. Reading a resource is not subject to the inline ceiling.

## Errors

Errors are returned as a tool result with `isError: true` and a single text block holding `{ "error": <code>, "message": <text>, "retryable": <boolean> }`. `error` is the `PimError` code from `@miguelarios/pim-core`; `retryable` is `true` for transient failures.

| Code | When |
|---|---|
| `INVALID_INPUT` | The arguments cannot work: an empty `uids`, a self-copy, an `update_draft` that changes nothing or targets a message that is not a draft, a `from` address not in `SMTP_ALLOWED_FROM`, an attachment path outside `EMAIL_ATTACHMENT_DIR`. |
| `FOLDER_NOT_FOUND` | A `folder`, `destination` or `path` the server does not have (RFC 5530 `NONEXISTENT` / `TRYCREATE`, or the server's equivalent text). The message names the folder and quotes the server. |
| `EMAIL_NOT_FOUND`, `ATTACHMENT_NOT_FOUND` | No message with that `uid`, or no part with that `partId`. |
| `OPERATION_FAILED` | Any other command the IMAP server refused, with its reason in `message`. Retryable only for `UNAVAILABLE` / `INUSE` and Microsoft 365 throttling. |
| `SEND_FAILED` | The SMTP server refused the envelope or the message. Retryable only for a 4xx (temporary) reply. |
| `AUTH_FAILED` | The IMAP or SMTP server rejected the credentials. |
| `CONNECTION_FAILED`, `CONNECTION_TIMEOUT` | The server could not be reached, or stopped answering. Retryable. |
| `INTERNAL_ERROR` | Anything unclassified. |
