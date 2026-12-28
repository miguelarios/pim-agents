import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { ErrorCode, PimError } from "@miguelarios/pim-core";
import {
  type CallToolResult,
  type ServerContext,
  type ToolDef,
  type ToolResult,
  confirmDestructive,
  fail,
  promptText,
  structured,
  toolError,
} from "@miguelarios/pim-core/mcp";
import {
  type AddressObject,
  type Attachment as Attachment_,
  type ParsedMail,
  simpleParser,
} from "mailparser";
import { htmlToMarkdown, sanitizeEmailHtml } from "../htmlToMarkdown.js";
import { markdownBodies } from "../markdownBody.js";
import { attachmentUri, rawEmailUri } from "../resources/imapResources.js";
import { type SearchParams, buildSearchCriteria } from "../search.js";
import type { EmailFull, EmailSummary, ImapService } from "../services/ImapService.js";
import {
  type ComposeOptions,
  type SmtpService,
  ensureMessageId,
  headerMessageId,
} from "../services/SmtpService.js";
import {
  archiveResultSchema,
  attachmentSchema,
  copyResultSchema,
  createFolderResultSchema,
  deleteFolderResultSchema,
  deleteResultSchema,
  emailFullSchema,
  folderListSchema,
  folderStatusSchema,
  markResultSchema,
  moveResultSchema,
  rawEmailSchema,
  renameFolderResultSchema,
  searchResultSchema,
  sendResultSchema,
  threadResultSchema,
  updateDraftResultSchema,
} from "./emailSchemas.js";

/**
 * Bytes above which a payload comes back as a resource link rather than inline
 * base64.
 *
 * Matches `MAX_INLINE_CALENDAR_BYTES`, which has guarded calendar parts since
 * they were added — attachments are the payloads most likely to be large, so
 * there is no case for a looser limit here than the one text parts already
 * live under. Base64 inflates by a third on top of this, so the ceiling is
 * conservative by design.
 */
export const DEFAULT_MAX_INLINE_BYTES = 256 * 1024;

/**
 * The configured inline ceiling. `0` links everything; anything unparseable
 * falls back to the default rather than disabling the guard, since a typo in
 * an env var should not restore the unbounded behaviour.
 */
function maxInlineBytes(): number {
  const raw = process.env.EMAIL_MAX_INLINE_BYTES;
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_INLINE_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MAX_INLINE_BYTES;
  return parsed;
}

/** Human-readable bytes, for the note that explains a link. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Both backing services, passed to every handler as one unit. */
export interface EmailServices {
  imap: ImapService;
  smtp: SmtpService;
}

/**
 * One attachment as the tool accepts it. `content` is a JSON string, so binary
 * needs `encoding: "base64"` to survive the trip — see {@link resolveAttachment}.
 */
type Attachment = {
  filename: string;
  path?: string;
  content?: string;
  contentType?: string;
  encoding?: "base64" | "utf8";
};

/** An attachment as the SMTP layer takes it, with `content` already decoded. */
type ResolvedAttachment = {
  filename: string;
  path?: string;
  content?: string | Buffer;
  contentType?: string;
  cid?: string;
  contentDisposition?: "attachment" | "inline";
};

/**
 * Decodes strict, canonical base64.
 *
 * `Buffer.from(s, "base64")` cannot be used as the check: it silently discards
 * anything outside the alphabet, so a typo'd payload becomes a shorter, valid
 * Buffer and the recipient gets a corrupt file with no error anywhere. The
 * alphabet and length are checked first, then a re-encode catches non-canonical
 * trailing bits that the regex alone would accept.
 *
 * Line wrapping is tolerated because base64 is routinely stored wrapped, and
 * an attachment rejected for containing newlines would be a puzzle to debug.
 */
function decodeBase64(value: string, filename: string): Buffer {
  const compact = value.replace(/\s+/g, "");
  const wellFormed = /^[A-Za-z0-9+/]*={0,2}$/.test(compact) && compact.length % 4 === 0;
  const decoded = wellFormed ? Buffer.from(compact, "base64") : undefined;
  if (!decoded || decoded.toString("base64") !== compact) {
    throw new Error(
      `attachment "${filename}" declares encoding "base64" but content is not valid base64`,
    );
  }
  return decoded;
}

/**
 * Applies `encoding` and drops it, so the SMTP layer receives bytes rather
 * than a second decoding instruction.
 *
 * `encoding` describes `content` only. Pairing it with `path` means the caller
 * believes it does something, so it is rejected rather than ignored — a silent
 * no-op here reads as "the file was attached the way I asked".
 */
function resolveAttachment(att: Attachment): ResolvedAttachment {
  const { encoding, ...rest } = att;
  if (encoding !== undefined && att.content === undefined) {
    throw new Error(
      att.path === undefined
        ? `attachment "${att.filename}" sets encoding but has no content to apply it to`
        : `attachment "${att.filename}" sets encoding, which describes content, but attaches a path — drop encoding, or pass the bytes as base64 content instead`,
    );
  }
  if (encoding === "base64" && att.content !== undefined) {
    return { ...rest, content: decodeBase64(att.content, att.filename) };
  }
  return rest;
}

function assertAttachmentPathAllowed(p: string): void {
  const allowedRoot = process.env.EMAIL_ATTACHMENT_DIR;
  if (!allowedRoot) {
    throw new Error(
      "attachments[].path is disabled — set EMAIL_ATTACHMENT_DIR to a directory to allow file attachments, or pass content instead",
    );
  }
  const root = realpathSync(resolve(allowedRoot));
  const target = realpathSync(resolve(p));
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`attachment path is outside EMAIL_ATTACHMENT_DIR: ${p}`);
  }
}

/** Lower-cased and trimmed, for comparing and de-duplicating addresses. */
function addressKey(address: string): string {
  return address.trim().toLowerCase();
}

/**
 * Returns a function that turns header address lists into plain addresses,
 * dropping every address the account owns and any address an earlier call
 * already emitted.
 *
 * Seeding the set with our own addresses drops them and de-duplicates in one
 * pass: an address already "placed" is never emitted again.
 */
function addressPicker(
  ownAddresses: string[],
): (addresses: Array<{ address: string }> | undefined) => string[] {
  const placed = new Set(ownAddresses.map(addressKey));
  return (addresses) => {
    const out: string[] = [];
    for (const entry of addresses ?? []) {
      const address = entry?.address?.trim();
      if (!address) continue;
      const key = addressKey(address);
      if (placed.has(key)) continue;
      placed.add(key);
      out.push(address);
    }
    return out;
  };
}

/**
 * The original's author, as far as replies are concerned. RFC 5322 §3.6.2:
 * Reply-To is precisely the author's statement of where replies belong, so it
 * replaces From rather than joining it.
 */
function replyAuthors(original: EmailFull): Array<{ address: string }> {
  return original.replyTo?.length ? original.replyTo : [original.from];
}

/**
 * Works out who a plain reply goes to when the caller names nobody: the
 * original's author.
 *
 * When that author is this account — a follow-up to a message read back out of
 * Sent — the reply goes to the original's To instead, as a mail client does,
 * since a reply addressed to ourselves is never what was meant.
 */
function deriveReplyRecipients(original: EmailFull, ownAddresses: string[]): string[] {
  const take = addressPicker(ownAddresses);
  const authors = take(replyAuthors(original));
  return authors.length > 0 ? authors : take(original.to);
}

/**
 * Works out who a reply-all goes to, from the message being replied to.
 *
 * Every address the account owns is dropped, so the sender is not copied back
 * to themselves, and an address that appears twice across the headers is kept
 * once — at the strongest position it held, since To outranks Cc.
 */
function deriveReplyAllRecipients(
  original: EmailFull,
  ownAddresses: string[],
): { to: string[]; cc: string[]; bcc: string[] } {
  const take = addressPicker(ownAddresses);
  const to = [...take(replyAuthors(original)), ...take(original.to)];
  const cc = take(original.cc);
  // A received message never carries Bcc; one read back out of Sent or Drafts
  // does, and dropping it there would quietly narrow the thread.
  const bcc = take(original.bcc);

  // Everything on To was ours. Rather than send a message with an empty To
  // header, promote the Cc list — which is what a mail client does.
  if (to.length === 0 && cc.length > 0) {
    return { to: cc, cc: [], bcc };
  }
  return { to, cc, bcc };
}

/**
 * "On <date>, <name> <address> wrote:" — the line every mail client puts above
 * a quote. The date clause is dropped rather than left empty when the original
 * carries no Date header.
 */
function attributionLine(original: EmailFull): string {
  const { name, address } = original.from ?? {};
  const who = name && address ? `${name} <${address}>` : (address ?? name ?? "an unknown sender");
  return original.date ? `On ${original.date}, ${who} wrote:` : `${who} wrote:`;
}

/**
 * Prefixes each line with a quote marker, per RFC 3676 §4.5: a line that is
 * already quoted gains a level rather than a space, so nesting depth survives
 * a round trip through this function. A blank line becomes a bare ">" instead
 * of "> " so the quote carries no trailing whitespace.
 */
function quoteTextBody(body: string): string {
  return body
    .replace(/\r\n/g, "\n")
    .replace(/\s+$/, "")
    .split("\n")
    .map((line) => (line.startsWith(">") ? `>${line}` : line === "" ? ">" : `> ${line}`))
    .join("\n");
}

/**
 * `markdown` builds both body parts, so a `text` or `html` beside it would be
 * a second, competing body. Refused rather than merged: there is no reading of
 * "this text, and also this Markdown" that is clearly what the caller meant.
 */
function markdownConflict(args: { markdown?: string; text?: string; html?: string }) {
  if (args.markdown !== undefined && (args.text !== undefined || args.html !== undefined)) {
    return invalid(
      "markdown builds both the plain-text and HTML parts — pass markdown alone, or text and/or html without it",
    );
  }
  return undefined;
}

const MARKDOWN_PROP = {
  type: "string",
  description:
    "Body written in Markdown (GitHub-flavoured: bullets, numbered lists, **bold**, _italic_, [links](https://…), headings, tables; a single line break stays a line break). Sent as both an HTML part, rendered from it, and a plain-text part, the Markdown as written, so every mail client shows something readable. Use this for any formatted email instead of writing HTML. Cannot be combined with text or html.",
} as const;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * The quoted original, in whichever body formats the reply itself uses.
 *
 * A reply's text and HTML parts must say the same thing, so each is quoted
 * from the original's matching part where there is one and converted where
 * there is not: HTML becomes markdown for the text quote, and text is escaped
 * into the HTML quote. Conversion failure yields no quote for that part rather
 * than failing the send — an unquoted reply still delivers.
 */
async function quoteOriginalBodies(
  original: EmailFull,
  want: { text: boolean; html: boolean },
): Promise<{ text?: string; html?: string }> {
  const attribution = attributionLine(original);
  const quoted: { text?: string; html?: string } = {};

  if (want.text) {
    let source = original.textBody;
    if (source === undefined && original.htmlBody) {
      try {
        source = await htmlToMarkdown(original.htmlBody);
      } catch {
        source = undefined;
      }
    }
    if (source?.trim()) {
      quoted.text = `${attribution}\n\n${quoteTextBody(source)}`;
    }
  }

  if (want.html) {
    // The original's markup is sanitised before it goes back out. Quoting it
    // verbatim would re-send the sender's script, style, tracking pixels and
    // document wrapper under our own From, to every recipient of the reply —
    // the text path escapes for the same reason.
    const quotedHtml = original.htmlBody ? sanitizeEmailHtml(original.htmlBody).trim() : "";
    const source =
      quotedHtml ||
      (original.textBody?.trim()
        ? `<pre style="white-space:pre-wrap;font-family:inherit">${escapeHtml(original.textBody)}</pre>`
        : undefined);
    if (source) {
      const style = "margin:0 0 0 0.8ex;border-left:2px solid #ccc;padding-left:1ex";
      quoted.html = `<p>${escapeHtml(attribution)}</p><blockquote type="cite" style="${style}">${source}</blockquote>`;
    }
  }

  return quoted;
}

/** "Name <address>", or the bare address when there is no display name. */
function formatAddress(entry: { name?: string; address: string }): string {
  return entry.name ? `${entry.name} <${entry.address}>` : entry.address;
}

/**
 * The header block every mail client writes above a forwarded message. Lines
 * the original does not have are omitted rather than left blank, so a message
 * with no Cc does not claim an empty one.
 */
function forwardedHeaderLines(original: EmailFull): string[] {
  const lines = [`From: ${formatAddress(original.from)}`];
  if (original.date) lines.push(`Date: ${original.date}`);
  if (original.subject) lines.push(`Subject: ${original.subject}`);
  if (original.to?.length) lines.push(`To: ${original.to.map(formatAddress).join(", ")}`);
  if (original.cc?.length) lines.push(`Cc: ${original.cc.map(formatAddress).join(", ")}`);
  return lines;
}

const FORWARD_SEPARATOR = "---------- Forwarded message ----------";

/**
 * Builds the forwarded body in both formats.
 *
 * The text part is authoritative — every message can carry one — while the
 * HTML part is emitted only when the original had HTML to preserve, since
 * inventing markup for a plain-text original gains the recipient nothing.
 */
async function buildForwardedBodies(
  original: EmailFull,
  note: string | undefined,
): Promise<{ text: string; html?: string }> {
  const headerLines = forwardedHeaderLines(original);

  let textOriginal = original.textBody;
  if (textOriginal === undefined && original.htmlBody) {
    try {
      textOriginal = await htmlToMarkdown(original.htmlBody);
    } catch {
      textOriginal = undefined;
    }
  }
  const textParts = [FORWARD_SEPARATOR, ...headerLines, "", textOriginal ?? ""];
  const text = [...(note ? [note, ""] : []), ...textParts].join("\n").replace(/\s+$/, "");

  let html: string | undefined;
  if (original.htmlBody) {
    const headerHtml = headerLines.map((line) => escapeHtml(line)).join("<br>");
    // The note's own line breaks have to survive into the HTML part, or a
    // multi-line covering note renders as one run-on paragraph while the text
    // part keeps its shape — and the two parts would no longer say the same
    // thing, which is the whole point of emitting both.
    const noteHtml = note ? `<p>${escapeHtml(note).replace(/\r?\n/g, "<br>")}</p>` : "";
    const blockHtml = `<p>${escapeHtml(FORWARD_SEPARATOR)}<br>${headerHtml}</p>`;
    html = `${noteHtml}${blockHtml}${original.htmlBody}`;
  }

  return { text, html };
}

async function archiveSent(
  { imap, smtp }: EmailServices,
  raw: Buffer,
): Promise<{ folder: string; archiveStatus?: "saved" | "unconfirmed" }> {
  if (smtp.config.autoSent) return { folder: "Sent" };

  const configuredFolder = smtp.config.sentFolder;
  let folder = configuredFolder ?? "Sent";
  try {
    folder = configuredFolder ?? (await imap.getSpecialUseFolder("\\Sent"));
    // An explicitly configured shared mailbox may allow APPEND without allowing \Seen.
    const result = await imap.appendMessage(folder, raw, configuredFolder ? [] : ["\\Seen"]);
    if (result.acknowledged !== false) return { folder, archiveStatus: "saved" };
    console.error("[email-mcp] SMTP accepted; IMAP did not acknowledge the Sent copy. Do not resend.");
  } catch (error) {
    console.error(
      "[email-mcp] SMTP accepted; the Sent copy could not be confirmed. Do not resend.",
      error,
    );
  }
  return { folder, archiveStatus: "unconfirmed" };
}

/**
 * The last mile shared by send_email and forward_email: compose the message,
 * then either APPEND it to Drafts or put it on the wire and file a copy in
 * Sent. Both callers reach it having already passed their confirmation gate.
 */
async function deliver(
  { imap, smtp }: EmailServices,
  messageOptions: ComposeOptions,
  saveToDrafts: boolean,
): Promise<ToolResult> {
  if (saveToDrafts) {
    // Draft mode: keep Bcc in the saved message so a later send_draft can
    // still deliver to it — the header is stripped at send time.
    const rawMessage = await smtp.composeRawMessage(messageOptions, { keepBcc: true });
    const draftsFolder = await imap.getSpecialUseFolder("\\Drafts");
    const appendResult = await imap.appendMessage(draftsFolder, rawMessage, ["\\Draft", "\\Seen"]);
    return structured({
      status: "draft" as const,
      uid: appendResult.uid,
      folder: draftsFolder,
    });
  }

  // Send mode: SMTP send + APPEND to Sent (Bcc stripped per RFC 2822 default)
  const rawMessage = await smtp.composeRawMessage(messageOptions);
  const envelope = {
    from: smtp.config.smtp.user,
    to: [...messageOptions.to, ...(messageOptions.cc || []), ...(messageOptions.bcc || [])],
  };
  const sendResult = await smtp.sendRawMessage(rawMessage, envelope);

  return structured({
    status: "sent" as const,
    messageId: sendResult.messageId,
    ...(await archiveSent({ imap, smtp }, rawMessage)),
  });
}

/**
 * One parsed address as a header value nodemailer will parse back the same way.
 * A display name is always quoted: "Doe, Jane" unquoted would split into two
 * recipients.
 */
function headerAddress(entry: { name?: string; address?: string }): string | undefined {
  const address = entry.address?.trim();
  if (!address) return undefined;
  return entry.name ? `"${entry.name.replace(/(["\\])/g, "\\$1")}" <${address}>` : address;
}

/** A parsed address header as header values, group members included. */
function parsedAddresses(field: AddressObject | AddressObject[] | undefined): string[] {
  const objects = Array.isArray(field) ? field : field ? [field] : [];
  return objects
    .flatMap((object) => object.value)
    .flatMap((entry) => (entry.group ? entry.group : [entry]))
    .map(headerAddress)
    .filter((value): value is string => value !== undefined);
}

/** Flags a draft's new version carries over: the old ones, plus \Draft. */
function draftFlags(previous: string[]): string[] {
  // \Recent is server-set and \Deleted would have it expunged on arrival.
  const kept = previous.filter((flag) => !/^\\(recent|deleted)$/i.test(flag));
  return kept.some((flag) => flag.toLowerCase() === "\\draft") ? kept : [...kept, "\\Draft"];
}

/**
 * A part's Content-Type with its parameters — a text attachment's charset, an
 * invitation's METHOD — minus `name`, which nodemailer writes from the filename.
 * mailparser's `contentType` is the bare type, and re-attaching with only that
 * would turn a Latin-1 CSV into mojibake.
 */
function fullContentType(att: Attachment_): string {
  const header = att.headers?.get("content-type") as
    | { value?: string; params?: Record<string, string> }
    | undefined;
  const params = Object.entries(header?.params ?? {})
    .filter(([key]) => key.toLowerCase() !== "name")
    .map(([key, value]) => `; ${key}=${/^[\w.+-]+$/.test(value) ? value : JSON.stringify(value)}`);
  return `${att.contentType}${params.join("")}`;
}

/**
 * The draft's non-body parts: its attachments, and a calendar invitation if it
 * carries one.
 *
 * An invitation is a text/calendar alternative with a METHOD and no filename.
 * mailparser lists it among the attachments, and re-attaching it as one would
 * turn a meeting request into a file called attachment-0, so it is handed back
 * as an `icalEvent` instead. nodemailer writes an `invite.ics` copy beside
 * every icalEvent; that copy is dropped here, or each update would add another.
 */
function parsedDraftParts(mail: ParsedMail): {
  attachments: ResolvedAttachment[];
  icalEvent?: { method?: string; content: string };
} {
  let icalEvent: { method?: string; content: string } | undefined;
  const rest: Attachment_[] = [];
  for (const att of mail.attachments) {
    const header = att.headers?.get("content-type") as
      | { params?: Record<string, string> }
      | undefined;
    const method = header?.params?.method;
    if (!icalEvent && att.contentType === "text/calendar" && method && !att.filename) {
      icalEvent = { method, content: att.content.toString("utf8") };
    } else {
      rest.push(att);
    }
  }
  const attachments = rest
    .filter(
      (att) =>
        !(
          icalEvent &&
          att.filename === "invite.ics" &&
          att.content.toString("utf8") === icalEvent.content
        ),
    )
    .map(
      (att, index): ResolvedAttachment => ({
        filename: att.filename || `attachment-${index}`,
        content: att.content,
        contentType: fullContentType(att),
        ...(att.cid ? { cid: att.cid } : {}),
        ...(att.contentDisposition === "inline" || att.contentDisposition === "attachment"
          ? { contentDisposition: att.contentDisposition as "inline" | "attachment" }
          : {}),
      }),
    );
  return { attachments, ...(icalEvent ? { icalEvent } : {}) };
}

/**
 * Headers a draft may carry that change how the sent message is handled —
 * a read-receipt request, a priority — and that composing afresh would drop.
 * Everything else is either rebuilt (From, To, threading…), regenerated
 * (Message-ID, Date, MIME structure) or a client's private state.
 */
const CARRIED_HEADERS = new Set([
  "disposition-notification-to",
  "return-receipt-to",
  "x-priority",
  "x-msmail-priority",
  "importance",
  "priority",
  "sensitivity",
]);

/** The draft's carried-over headers, verbatim as they were encoded. */
function carriedHeaders(mail: ParsedMail): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  for (const { key, line } of mail.headerLines ?? []) {
    if (!CARRIED_HEADERS.has(key.toLowerCase())) continue;
    const colon = line.indexOf(":");
    headers[line.slice(0, colon).trim()] = line.slice(colon + 1).replace(/^[ \t]+/, "");
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/** Runs a handler body, converting anything thrown into a tool execution error. */
async function run(body: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await body();
  } catch (err) {
    return toolError(err);
  }
}

function invalid(message: string): CallToolResult {
  return fail("INVALID_INPUT", message);
}

/**
 * The filters search_emails takes, shared with the bulk actions' `query` so a
 * query that was previewed with search_emails selects the same messages.
 */
const SEARCH_FILTER_PROPS = {
  subject: {
    type: "string",
    description:
      "Search subject line. Multiple words are ANDed. Use -term to exclude. Use quotes for exact phrase: '\"weekly report\"'.",
  },
  from: {
    type: "string",
    description: "Match sender name or email address (substring match).",
  },
  to: {
    type: "string",
    description: "Match recipient name or email address (substring match).",
  },
  cc: { type: "string", description: "Match CC recipient (substring match)." },
  bcc: { type: "string", description: "Match BCC recipient (substring match)." },
  body: {
    type: "string",
    description:
      "Search body text. Multiple words are ANDed. Use -term to exclude. Use quotes for exact phrase: '\"project update\"'.",
  },
  hasWords: {
    type: "string",
    description:
      'Search all message content (headers + body, IMAP TEXT). Multiple words are ANDed. Use quotes for exact phrase. Use -term for exclusion. Examples: "budget", "report -draft", \'"quarterly report"\'.',
  },
  since: {
    type: "string",
    description:
      "Emails on or after this date (YYYY-MM-DD), from midnight in the configured time zone. A date-time with no offset is read in that zone too.",
  },
  before: {
    type: "string",
    description:
      "Emails before this date (YYYY-MM-DD), up to midnight in the configured time zone.",
  },
  unread: {
    type: "boolean",
    description:
      'Filter by unread status. true matches unread only, false matches read only. Omit to match both — do not send false to mean "any".',
  },
  flagged: {
    type: "boolean",
    description:
      'Filter by flagged/starred status. true matches flagged only, false matches unflagged only. Omit to match both — do not send false to mean "any".',
  },
  hasAttachment: {
    type: "boolean",
    description:
      "true matches emails with attachments. false is not a filter (IMAP cannot express it) and matches both. Omit to match both.",
  },
  tags: {
    type: "array",
    items: { type: "string" },
    description: "Filter by IMAP keyword flags.",
  },
} as const;

const QUERY_PROP = {
  type: "object",
  properties: SEARCH_FILTER_PROPS,
  additionalProperties: false,
  description:
    "Act on every message in the folder that matches these filters, instead of naming uids. Takes the same filters as search_emails, combined with AND; at least one is required. Pair with dryRun to see the match count and a sample first.",
} as const;

const DRY_RUN_PROP = {
  type: "boolean",
  description:
    "With query: report how many messages match, a sample of the newest, and whether the real call would ask for confirmation, without changing anything.",
} as const;

/** Matches shown by a dry run. */
const DRY_RUN_SAMPLE = 10;

/** Default for EMAIL_BULK_CONFIRM_ABOVE. */
export const DEFAULT_BULK_CONFIRM_ABOVE = 50;

/**
 * Matches above which an action by query asks the user first. `0` asks for
 * every query that matches anything; an unparseable value falls back to the
 * default rather than switching the guard off.
 */
function bulkConfirmAbove(): number {
  const raw = process.env.EMAIL_BULK_CONFIRM_ABOVE;
  if (raw === undefined || raw.trim() === "") return DEFAULT_BULK_CONFIRM_ABOVE;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) return DEFAULT_BULK_CONFIRM_ABOVE;
  return parsed;
}

/** The selector every bulk action takes: explicit UIDs, or a query. */
interface BulkSelector {
  folder?: string;
  uids?: number[];
  query?: SearchParams;
  dryRun?: boolean;
}

type Selection =
  | { status: "proceed"; uids: number[]; byQuery: boolean }
  | { status: "interrupt"; result: ToolResult };

/**
 * Turns `uids` or `query` into the UIDs to act on, answering a dry run and
 * running the confirmation gate on the way.
 *
 * Explicit UIDs pass straight through: the caller has already seen those
 * messages. A query is resolved here, and asks the user first when it matches
 * more than EMAIL_BULK_CONFIRM_ABOVE messages, or always when `alwaysConfirm`
 * says the action is one to be careful with (a move to Trash). The prompt
 * names the count, which is the number the user is actually agreeing to.
 *
 * On a confirmed retry the query runs again, so mail that arrived in between
 * is included. The gate is re-checked against the new count, but an answer
 * already given stands — the same as any other confirmed action re-entering
 * its handler.
 */
async function selectMessages(
  args: BulkSelector,
  imap: ImapService,
  ctx: ServerContext,
  confirm: {
    key: string;
    prompt: (count: number, folder: string) => string;
    /** The answer field's label: "Move them?". */
    title: string;
    alwaysConfirm?: boolean;
  },
): Promise<Selection> {
  const folder = args.folder || "INBOX";
  const hasUids = args.uids !== undefined;
  const hasQuery = args.query !== undefined;

  if (hasUids === hasQuery) {
    return {
      status: "interrupt",
      result: invalid("give either uids or query — exactly one of them"),
    };
  }

  if (hasUids) {
    if (!Array.isArray(args.uids) || args.uids.length === 0) {
      return {
        status: "interrupt",
        result: invalid("uids must be a non-empty array of message UIDs"),
      };
    }
    if (args.dryRun) {
      return {
        status: "interrupt",
        result: invalid("dryRun previews a query; with uids the messages are already named"),
      };
    }
    return { status: "proceed", uids: args.uids, byQuery: false };
  }

  const query = args.query;
  if (typeof query !== "object" || query === null || Array.isArray(query)) {
    return { status: "interrupt", result: invalid("query must be an object of search filters") };
  }
  // An empty query is "everything in the folder". That is too easy to send by
  // accident to be the meaning of {}, so it has to be asked for with a filter.
  // Judged on the criteria the server would get, not on the arguments, so a
  // value that trims away (a blank tag, a lone "-") cannot slip through.
  let criteria: ReturnType<typeof buildSearchCriteria>;
  try {
    criteria = buildSearchCriteria(query);
  } catch (err) {
    return { status: "interrupt", result: toolError(err) };
  }
  if (!Array.isArray(criteria) && criteria.all === true && Object.keys(criteria).length === 1) {
    return {
      status: "interrupt",
      result: invalid(
        "query needs at least one filter — an empty query would select the whole folder",
      ),
    };
  }

  let matched: { uids: number[]; sample: EmailSummary[] };
  try {
    matched = await imap.matchEmails(folder, query, args.dryRun ? DRY_RUN_SAMPLE : 0);
  } catch (err) {
    return { status: "interrupt", result: toolError(err) };
  }
  const count = matched.uids.length;
  const needsConfirm = count > 0 && (confirm.alwaysConfirm === true || count > bulkConfirmAbove());

  if (args.dryRun) {
    return {
      status: "interrupt",
      result: structured({
        status: "dry_run" as const,
        folder,
        matched: count,
        sample: matched.sample,
        wouldConfirm: needsConfirm,
      }),
    };
  }

  if (needsConfirm) {
    const gate = confirmDestructive(ctx, confirm.key, confirm.prompt(count, folder), {
      title: confirm.title,
    });
    if (gate.status === "interrupt") return gate;
  }
  return { status: "proceed", uids: matched.uids, byQuery: true };
}

/**
 * The account's folder for a special use, or undefined when it has none. Any
 * other failure is thrown: a lost connection must not read as "no such folder".
 */
async function specialUseFolder(imap: ImapService, flag: string): Promise<string | undefined> {
  try {
    return await imap.getSpecialUseFolder(flag);
  } catch (error) {
    if (error instanceof PimError && error.code === ErrorCode.FOLDER_NOT_FOUND) return undefined;
    throw error;
  }
}

/** Whether `destination` is the Trash folder. An account with no Trash cannot be moving to it. */
async function isTrash(imap: ImapService, destination: string): Promise<boolean> {
  return (await specialUseFolder(imap, "\\Trash")) === destination;
}

/** "1 email" / "240 emails". */
function emails(count: number): string {
  return count === 1 ? "1 email" : `${count} emails`;
}

const FOLDER_PROP = {
  type: "string",
  description: "IMAP folder. Defaults to INBOX.",
} as const;

const UIDS_PROP = (description: string) =>
  ({ type: "array", items: { type: "number" }, description }) as const;

/** The attachments parameter, as send_email and update_draft take it. */
const ATTACHMENTS_PROP = {
  type: "array",
  items: {
    type: "object",
    properties: {
      filename: { type: "string" },
      path: {
        type: "string",
        description:
          "File path to attach. Disabled unless the server has EMAIL_ATTACHMENT_DIR set to an allowed directory; the resolved path must be inside it. Use content instead if unavailable.",
      },
      content: { type: "string", description: "Content to attach, as a string." },
      encoding: {
        type: "string",
        enum: ["base64", "utf8"],
        description:
          "How to read content. Use base64 to attach binary — a PDF or image, or an attachment fetched with download_attachment. Omitted or utf8 attaches content as text, which corrupts binary. Cannot be combined with path.",
      },
      contentType: {
        type: "string",
        description:
          "MIME type, e.g. application/pdf. Defaults to a guess from filename, so set it when the filename has no extension or the guess would be wrong.",
      },
    },
    required: ["filename"],
  },
  description: "File attachments.",
} as const;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const EMAIL_TOOLS: ReadonlyArray<ToolDef<EmailServices>> = [
  {
    name: "search_emails",
    title: "Search Emails",
    description:
      "Search and list emails in a folder. Returns email summaries with configurable sorting (default: date descending). All filters combine with AND logic. Use the dedicated fields (subject, from, to, etc.) for most searches. Sorting uses the server's native SORT command where the server supports it, which makes pagination exact at any size; where it does not, the result set is sorted here instead and for >1000 results a non-date sort is approximate (ordered within the page only).",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        folder: { type: "string", description: 'IMAP folder path. Defaults to "INBOX".' },
        ...SEARCH_FILTER_PROPS,
        limit: { type: "number", description: "Max results to return. Defaults to 50." },
        offset: {
          type: "number",
          description: "Number of results to skip for pagination. Defaults to 0.",
        },
        sortBy: {
          type: "string",
          enum: ["date", "from", "subject"],
          description: "Sort field. Defaults to date.",
        },
        sortOrder: {
          type: "string",
          enum: ["asc", "desc"],
          description: "Sort direction. Defaults to desc (newest first for date).",
        },
      },
    },
    outputSchema: searchResultSchema,
    handler: (
      args: SearchParams & {
        folder?: string;
        limit?: number;
        offset?: number;
        sortBy?: "date" | "from" | "subject";
        sortOrder?: "asc" | "desc";
      },
      { imap },
    ) =>
      run(async () => {
        const searchParams: SearchParams = {
          hasWords: args.hasWords,
          body: args.body,
          from: args.from,
          to: args.to,
          cc: args.cc,
          bcc: args.bcc,
          subject: args.subject,
          since: args.since,
          before: args.before,
          unread: args.unread,
          flagged: args.flagged,
          hasAttachment: args.hasAttachment,
          tags: args.tags,
        };
        const emails = await imap.searchEmails(args.folder || "INBOX", searchParams, {
          limit: args.limit || 50,
          offset: args.offset || 0,
          sortBy: args.sortBy ?? "date",
          sortOrder: args.sortOrder ?? "desc",
        });
        return structured({ emails, count: emails.length });
      }),
  },
  {
    name: "get_email",
    title: "Get Email",
    description:
      "Fetch a full email by UID including headers, body, and attachment metadata. Calendar invitations (text/calendar parts, even inline ones without a filename) are surfaced in calendarParts with their iTIP method and decoded iCalendar content. Returns body as markdown by default for token efficiency. Use format='html' or format='text' for raw content.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        folder: {
          type: "string",
          description: "IMAP folder containing the email. Defaults to INBOX.",
        },
        uid: { type: "number", description: "The UID of the email to fetch." },
        format: {
          type: "string",
          enum: ["markdown", "html", "text"],
          description:
            "Body format to return. 'markdown' (default) converts HTML to clean markdown for token efficiency. 'html' returns raw HTML. 'text' returns plain text only.",
        },
      },
      required: ["uid"],
    },
    outputSchema: emailFullSchema,
    handler: (
      args: { folder?: string; uid: number; format?: "markdown" | "html" | "text" },
      { imap },
    ) =>
      run(async () => {
        const format = args.format || "markdown";
        const email = await imap.fetchEmail(args.folder || "INBOX", args.uid);

        if (format === "markdown") {
          try {
            if (email.htmlBody) {
              email.markdownBody = await htmlToMarkdown(email.htmlBody);
            } else if (email.textBody) {
              email.markdownBody = email.textBody;
            }
            delete email.htmlBody;
            delete email.textBody;
          } catch {
            // Conversion failed — fall back to returning raw bodies unchanged
          }
        } else if (format === "text") {
          delete email.htmlBody;
        } else if (format === "html") {
          delete email.textBody;
        }

        return structured(email);
      }),
  },
  {
    name: "get_thread",
    title: "Get Thread",
    description:
      "Fetch the whole conversation a message belongs to, oldest first. Given any message in a thread, this follows its References chain back to the root and finds everything that cites it — or uses the server's own thread id where the server keeps one. By default it looks in the message's folder and the account's Sent folder, so your own replies are part of the conversation rather than missing from it; pass folders to search elsewhere. Returns summaries, not bodies — use get_email for the text of any one message.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        folder: {
          type: "string",
          description: "IMAP folder holding the message to start from. Defaults to INBOX.",
        },
        uid: {
          type: "number",
          description: "UID of any message in the thread — the root or any reply.",
        },
        folders: {
          type: "array",
          items: { type: "string" },
          description:
            "Folders to search for thread members. Defaults to the message's folder plus the account's Sent folder. Pass this to search an archive as well; a folder that cannot be opened is skipped rather than failing the call.",
        },
      },
      required: ["uid"],
    },
    outputSchema: threadResultSchema,
    handler: (args: { folder?: string; uid: number; folders?: string[] }, { imap }) =>
      run(async () => {
        const folder = args.folder || "INBOX";

        let folders: string[];
        if (args.folders !== undefined) {
          if (!Array.isArray(args.folders) || args.folders.length === 0) {
            return invalid("folders must be a non-empty array of folder paths");
          }
          folders = args.folders;
        } else {
          // Sent by default: a conversation with your own replies missing from
          // it is not the conversation. An account with no resolvable Sent
          // folder simply gets the one folder.
          folders = [folder];
          const sent = await specialUseFolder(imap, "\\Sent");
          if (sent !== undefined && sent !== folder) folders.push(sent);
        }

        const thread = await imap.fetchThread(folder, args.uid, folders);
        return structured({
          rootMessageId: thread.rootMessageId,
          count: thread.messages.length,
          messages: thread.messages,
        });
      }),
  },
  {
    name: "send_email",
    title: "Send Email",
    description:
      "Compose and send an email, or save it as a draft. Supports replies with automatic threading — when replyToUid is provided, the tool fetches the original email, sets correct In-Reply-To/References headers and Re: subject prefix automatically, and addresses the reply to the original's sender unless to is given. Set saveToDrafts to true to save to the Drafts folder instead of sending. Sending (but not saving a draft) asks the user to confirm first. Sent emails are automatically copied to the Sent folder.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "array",
          items: { type: "string" },
          description:
            "Recipient email addresses. Required for a new email. When replying (replyToUid set) and omitted, defaults to the original's Reply-To (or its From) — or, with replyAll, to everyone on the original. Giving it explicitly overrides the derived list.",
        },
        cc: {
          type: "array",
          items: { type: "string" },
          description:
            "CC email addresses. Under replyAll, omitting this derives the CC list from the original; giving it overrides that list.",
        },
        bcc: {
          type: "array",
          items: { type: "string" },
          description:
            "BCC email addresses. Under replyAll, omitting this carries over the original's BCC when there is one to carry — see replyAll.",
        },
        subject: {
          type: "string",
          description:
            "Email subject line. Required for new emails. When replyToUid is set and subject is omitted, automatically uses 'Re: <original subject>'. When provided explicitly, used as-is.",
        },
        markdown: MARKDOWN_PROP,
        text: {
          type: "string",
          description:
            "Plain text body, sent exactly as given: Markdown here is not rendered, and arrives as literal asterisks and dashes. For formatting use markdown.",
        },
        html: { type: "string", description: "HTML body." },
        attachments: ATTACHMENTS_PROP,
        replyToUid: {
          type: "number",
          description:
            "UID of the email to reply to. When set, the tool automatically fetches the original email's Message-ID and References chain, sets In-Reply-To and References headers, and prepends 'Re:' to the subject if not already present. The reply will appear threaded in all email clients.",
        },
        replyToFolder: {
          type: "string",
          description:
            "IMAP folder containing the email referenced by replyToUid. Defaults to INBOX.",
        },
        replyAll: {
          type: "boolean",
          description:
            "Reply to everyone on the original rather than only its sender. Requires replyToUid. To becomes the original's Reply-To (or its From) plus its To; CC becomes the original's CC; addresses this account owns are dropped so the reply is not sent back to the sender. When the original itself carries a BCC — which happens only for a message this account sent, read back from Sent or Drafts — those recipients are carried over too, and remain blind. An explicit to, cc or bcc overrides the corresponding derived list. Defaults to false.",
        },
        quoteOriginal: {
          type: "boolean",
          description:
            "When replying (replyToUid set), append the conventional quoted original below the new body: an 'On <date>, <sender> wrote:' attribution line, then the original as '>'-prefixed text or an HTML blockquote, matching whichever of text/html the reply uses. Defaults to true. Set false for a reply with no quote.",
        },
        saveToDrafts: {
          type: "boolean",
          description:
            "When true, saves the composed email to the Drafts folder instead of sending it. The draft will appear in any email client and can be edited there. Defaults to false.",
        },
        from: {
          type: "string",
          description:
            "Optional visible From address. Must be SMTP_USER or listed in the server's SMTP_ALLOWED_FROM allowlist; anything else is rejected. SMTP envelope delivery still uses the account sender, so an address on a different domain than SMTP_USER may fail DMARC at the recipient.",
        },
        fromName: {
          type: "string",
          description:
            "Optional visible display name for the From header. Useful when multiple agents share one allowed sender address. Changes only the display name, never the address.",
        },
      },
    },
    outputSchema: sendResultSchema,
    handler: async (
      args: {
        to?: string[] | string;
        cc?: string[] | string;
        bcc?: string[] | string;
        subject?: string;
        markdown?: string;
        text?: string;
        html?: string;
        attachments?: Attachment[];
        replyToUid?: number;
        replyToFolder?: string;
        replyAll?: boolean;
        quoteOriginal?: boolean;
        saveToDrafts?: boolean;
        from?: string;
        fromName?: string;
      },
      { imap, smtp },
      ctx,
    ) => {
      const list = (value: string[] | string | undefined): string[] | undefined =>
        value == null ? undefined : Array.isArray(value) ? value : [value];
      let to = list(args.to);
      let cc = list(args.cc);
      let bcc = list(args.bcc);
      const saveToDrafts = args.saveToDrafts || false;
      const replyAll = args.replyAll || false;

      // Validation: subject required when not replying
      if (!args.subject && !args.replyToUid) {
        return invalid("subject is required when not replying to an existing email");
      }
      if (replyAll && args.replyToUid === undefined) {
        return invalid("replyAll requires replyToUid — there is no thread to reply to without it");
      }
      const conflict = markdownConflict(args);
      if (conflict) return conflict;

      // Attachments are resolved before the gate, not inside the handler body.
      // Every failure here is the request being wrong, and a confirmation spent
      // on a send that was never going to happen is worse than no confirmation:
      // it teaches the user that confirming does not mean the mail went out.
      //
      // Shape is still checked before the path policy, so a request that
      // contradicts itself is answered on its own terms rather than with
      // whatever EMAIL_ATTACHMENT_DIR happens to be set to.
      let attachments: ResolvedAttachment[];
      try {
        attachments = (args.attachments ?? []).map((att) => {
          const resolved = resolveAttachment(att);
          if (resolved.path) assertAttachmentPathAllowed(resolved.path);
          return resolved;
        });
      } catch (err) {
        // `invalid` rather than a throw: these reach `toPimError`, which has no
        // pattern for them and would label plain caller error INTERNAL_ERROR.
        return invalid(err instanceof Error ? err.message : String(err));
      }

      // The original is fetched before the gate, not inside the handler body,
      // because under replyAll it is what decides the recipients — and a
      // confirmation that cannot name who the mail is going to is not a
      // confirmation. The cost is one extra FETCH per confirmation round trip.
      let original: EmailFull | undefined;
      if (args.replyToUid !== undefined) {
        try {
          original = await imap.fetchEmail(args.replyToFolder || "INBOX", args.replyToUid);
        } catch (err) {
          return toolError(err);
        }
      }

      if (replyAll && original) {
        const derived = deriveReplyAllRecipients(original, smtp.ownAddresses());
        // Per field, not all-or-nothing: an explicit `to` with a derived `cc`
        // is a real request ("reply to everyone, but send it to Ada").
        to ??= derived.to;
        cc ??= derived.cc;
        if (derived.bcc.length > 0) bcc ??= derived.bcc;

        // Checked on the effective recipients, after the overrides — not on
        // the derived ones before them. A caller who supplied `to` has named
        // someone, and the derivation finding only this account is then not a
        // problem to refuse over.
        if (to.length === 0 && (cc?.length ?? 0) === 0) {
          return invalid(
            "replyAll found no recipients other than this account — reply to the original's sender explicitly instead",
          );
        }
      } else if (original && to === undefined) {
        // A plain reply goes back to whoever wrote the original. Only an absent
        // `to` is filled in: an explicit empty list is the caller's own word.
        to = deriveReplyRecipients(original, smtp.ownAddresses());
        if (to.length === 0) {
          return invalid(
            "the original has no sender other than this account to reply to — pass to explicitly",
          );
        }
      }

      if (!to || to.length === 0) {
        return invalid(
          "to is required — pass recipient addresses, or set replyToUid to reply to the original's sender",
        );
      }

      // Saving a draft is reversible; actually putting mail on the wire is not.
      if (!saveToDrafts) {
        const recipients = [...to, ...(cc ?? []), ...(bcc ?? [])].join(", ");
        const gate = confirmDestructive(
          ctx,
          "confirm_send_email",
          `Send this email to ${recipients}${args.subject ? ` with subject "${promptText(args.subject)}"` : ""}? This cannot be undone.`,
          { title: "Send it?" },
        );
        if (gate.status === "interrupt") return gate.result;
      }

      return run(async () => {
        let subject = args.subject;

        // Threading, from the original already fetched above.
        let inReplyTo: string | undefined;
        let references: string[] | undefined;
        const rendered = args.markdown === undefined ? undefined : markdownBodies(args.markdown);
        let text = rendered?.text ?? args.text;
        let html = rendered?.html ?? args.html;
        if (original) {
          inReplyTo = original.messageId;
          references = [...(original.references || [])];
          if (original.messageId && !references.includes(original.messageId)) {
            references.push(original.messageId);
          }
          if (!subject) {
            const origSubject = original.subject || "";
            subject = origSubject.startsWith("Re:") ? origSubject : `Re: ${origSubject}`;
          }

          if (args.quoteOriginal !== false) {
            try {
              // A reply with neither body is still a reply, and the quote is
              // the only thing it can carry — so an empty reply quotes as text.
              const quoted = await quoteOriginalBodies(original, {
                text: text !== undefined || html === undefined,
                html: html !== undefined,
              });
              if (quoted.text) text = text ? `${text}\n\n${quoted.text}` : quoted.text;
              if (quoted.html) html = html ? `${html}\n${quoted.html}` : quoted.html;
            } catch {
              // A quote is a courtesy, not the message. Whatever went wrong
              // building it, the reply the caller wrote still goes out.
            }
          }
        }

        // Compose RFC 822 message
        const from = smtp.formatFromHeader(smtp.resolveFromAddress(args.from), args.fromName);

        const messageOptions = {
          from,
          to,
          cc,
          bcc,
          subject: subject as string,
          text,
          html,
          attachments: args.attachments === undefined ? undefined : attachments,
          inReplyTo,
          references,
        };

        return deliver({ imap, smtp }, messageOptions, saveToDrafts);
      });
    },
  },
  {
    name: "forward_email",
    title: "Forward Email",
    description:
      "Forward an existing message to new recipients, with an optional note above it. The body is reproduced under a '---------- Forwarded message ----------' header block naming the original's From, Date, Subject, To and Cc, and the original's attachments are re-attached unless includeAttachments is false. The subject becomes 'Fwd: <original subject>' unless given explicitly. A forward starts a new thread rather than joining the original's. Sending (but not saving a draft) asks the user to confirm first.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        folder: {
          type: "string",
          description: "IMAP folder containing the message to forward. Defaults to INBOX.",
        },
        uid: { type: "number", description: "UID of the message to forward." },
        to: { type: "array", items: { type: "string" }, description: "Recipient addresses." },
        cc: { type: "array", items: { type: "string" }, description: "CC addresses." },
        bcc: { type: "array", items: { type: "string" }, description: "BCC addresses." },
        note: {
          type: "string",
          description:
            "Optional text placed above the forwarded message, where a covering note goes.",
        },
        subject: {
          type: "string",
          description:
            "Subject line. Defaults to 'Fwd: <original subject>', and is not prefixed again when the original is already a forward.",
        },
        includeAttachments: {
          type: "boolean",
          description:
            "Re-attach the original's attachments. Defaults to true. Set false to forward the text alone — worth doing for a message with large attachments, since the bytes are pulled from IMAP and pushed back out over SMTP.",
        },
        saveToDrafts: {
          type: "boolean",
          description:
            "Save the forward to Drafts instead of sending it, so it can be edited in a mail client first. Defaults to false.",
        },
        from: {
          type: "string",
          description:
            "Optional visible From address. Must be SMTP_USER or listed in SMTP_ALLOWED_FROM; anything else is rejected.",
        },
        fromName: {
          type: "string",
          description: "Optional visible display name for the From header.",
        },
      },
      required: ["uid", "to"],
    },
    outputSchema: sendResultSchema,
    handler: async (
      args: {
        folder?: string;
        uid: number;
        to: string[] | string;
        cc?: string[] | string;
        bcc?: string[] | string;
        note?: string;
        subject?: string;
        includeAttachments?: boolean;
        saveToDrafts?: boolean;
        from?: string;
        fromName?: string;
      },
      services,
      ctx,
    ) => {
      const { imap, smtp } = services;
      const list = (value: string[] | string | undefined): string[] | undefined =>
        value == null ? undefined : Array.isArray(value) ? value : [value];
      const to = list(args.to) ?? [];
      const cc = list(args.cc);
      const bcc = list(args.bcc);
      const saveToDrafts = args.saveToDrafts || false;

      if (to.length === 0) {
        return invalid("to must be a non-empty array of recipient addresses");
      }

      // The original is read before the gate: its subject is what the
      // confirmation names, and a UID that does not exist should fail as a
      // lookup error rather than after the user has agreed to send it.
      let original: EmailFull;
      try {
        original = await imap.fetchEmail(args.folder || "INBOX", args.uid);
      } catch (err) {
        return toolError(err);
      }

      const subject =
        args.subject ??
        (/^fwd:/i.test(original.subject || "")
          ? original.subject
          : `Fwd: ${original.subject || ""}`);

      if (!saveToDrafts) {
        const recipients = [...to, ...(cc ?? []), ...(bcc ?? [])].join(", ");
        const gate = confirmDestructive(
          ctx,
          "confirm_forward_email",
          `Forward "${promptText(original.subject || "(no subject)")}" to ${recipients}? This cannot be undone.`,
          { title: "Forward it?" },
        );
        if (gate.status === "interrupt") return gate.result;
      }

      return run(async () => {
        const { text, html } = await buildForwardedBodies(original, args.note);

        // Attachments go IMAP → SMTP without passing through a tool result, so
        // the EMAIL_MAX_INLINE_BYTES ceiling — which exists to keep payloads
        // out of the model's context — deliberately does not apply here.
        // includeAttachments: false is the control for a large message.
        let attachments: ResolvedAttachment[] | undefined;
        if (args.includeAttachments !== false && original.attachments.length > 0) {
          attachments = [];
          for (const att of original.attachments) {
            const fetched = await imap.downloadAttachment(
              args.folder || "INBOX",
              args.uid,
              att.partId,
            );
            attachments.push({
              filename: fetched.filename,
              contentType: fetched.contentType,
              content: fetched.content,
            });
          }
        }

        const from = smtp.formatFromHeader(smtp.resolveFromAddress(args.from), args.fromName);

        // No In-Reply-To or References: a forward starts its own thread. Adding
        // them would file it under the original conversation in the recipient's
        // client, which is not what forwarding to a new audience means.
        return deliver(
          services,
          { from, to, cc, bcc, subject, text, html, attachments },
          saveToDrafts,
        );
      });
    },
  },
  {
    name: "move_email",
    title: "Move Email",
    description:
      "Move emails to a different IMAP folder, either the ones named by uids or every one matching a query (the same filters as search_emails). With a query, dryRun reports the match count and a sample without moving anything; a query matching many messages, or any query moving to Trash, asks the user to confirm with the count first.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Source IMAP folder. Defaults to INBOX." },
        uids: UIDS_PROP("UIDs of emails to move. Give this or query."),
        query: QUERY_PROP,
        dryRun: DRY_RUN_PROP,
        destination: { type: "string", description: "Destination folder path." },
      },
      required: ["destination"],
    },
    outputSchema: moveResultSchema,
    handler: async (args: BulkSelector & { destination: string }, { imap }, ctx) => {
      const folder = args.folder || "INBOX";
      if (args.query !== undefined && args.destination === folder) {
        return invalid(`destination is the source folder (${folder})`);
      }
      // A Trash move by query is recoverable, but it is the one bulk move most
      // likely to be a mistake that goes unnoticed, so it always asks.
      let toTrash: boolean;
      try {
        toTrash = args.query !== undefined && (await isTrash(imap, args.destination));
      } catch (err) {
        return toolError(err);
      }
      const selection = await selectMessages(args, imap, ctx, {
        key: "confirm_bulk_move_email",
        title: "Move them?",
        alwaysConfirm: toTrash,
        prompt: (count, from) =>
          `Move ${emails(count)} matching the query from ${from} to ${args.destination}?`,
      });
      if (selection.status === "interrupt") return selection.result;
      const { uids } = selection;

      return run(async () => {
        if (uids.length > 0) await imap.moveEmails(folder, uids, args.destination);
        return structured({
          status: "moved" as const,
          uids,
          count: uids.length,
          destination: args.destination,
        });
      });
    },
  },
  {
    name: "copy_email",
    title: "Copy Email",
    description:
      "Copy one or more emails into another IMAP folder, leaving the originals where they are. Use move_email to relocate them instead. When the server supports UIDPLUS, the result pairs each source UID with the UID its copy took in the destination; otherwise only the source UIDs come back, and the copy still happened.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      // Not idempotent: a second call adds a second copy rather than doing
      // nothing, since each COPY allocates a fresh UID in the destination.
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Source IMAP folder. Defaults to INBOX." },
        uids: UIDS_PROP("UIDs of emails to copy. They remain in the source folder."),
        destination: {
          type: "string",
          description:
            "Destination folder path. It must already exist — create_folder first if not.",
        },
      },
      required: ["uids", "destination"],
    },
    outputSchema: copyResultSchema,
    handler: (args: { folder?: string; uids: number[]; destination: string }, { imap }) =>
      run(async () => {
        if (!Array.isArray(args.uids) || args.uids.length === 0) {
          return invalid("uids must be a non-empty array of message UIDs");
        }
        const folder = args.folder || "INBOX";
        // A self-copy is legal IMAP and duplicates every message in place,
        // which is never what a caller reaching for "copy to a folder" wants.
        if (folder === args.destination) {
          return invalid(
            `destination is the source folder (${folder}) — this would duplicate the messages in place`,
          );
        }
        const copied = await imap.copyEmails(folder, args.uids, args.destination);
        return structured({
          status: "copied" as const,
          uids: args.uids,
          destination: args.destination,
          ...(copied ? { copied } : {}),
        });
      }),
  },
  {
    name: "mark_email",
    title: "Mark Email",
    description:
      'Set or unset flags on emails, either the ones named by uids or every one matching a query (the same filters as search_emails). Common flags: "\\Seen" (read), "\\Flagged" (starred). With a query, dryRun reports the match count and a sample without changing anything; a query matching many messages asks the user to confirm with the count first.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        folder: FOLDER_PROP,
        uids: UIDS_PROP("UIDs of emails to modify. Give this or query."),
        query: QUERY_PROP,
        dryRun: DRY_RUN_PROP,
        flags: {
          type: "array",
          items: { type: "string" },
          description: 'Flags to set/unset (e.g., "\\Seen", "\\Flagged").',
        },
        action: {
          type: "string",
          enum: ["add", "remove"],
          description: 'Whether to add or remove the flags. Defaults to "add".',
        },
      },
      required: ["flags"],
    },
    outputSchema: markResultSchema,
    handler: async (
      args: BulkSelector & { flags: string[]; action?: "add" | "remove" },
      { imap },
      ctx,
    ) => {
      // Checked before the query runs, so a bad call costs no connection.
      if (!Array.isArray(args.flags) || args.flags.length === 0) {
        return invalid("flags must be a non-empty array of IMAP flags or keywords");
      }
      const action = args.action || "add";
      const selection = await selectMessages(args, imap, ctx, {
        key: "confirm_bulk_mark_email",
        title: "Update them?",
        prompt: (count, folder) =>
          `${action === "add" ? "Set" : "Clear"} ${args.flags.join(", ")} on ${emails(count)} matching the query in ${folder}?`,
      });
      if (selection.status === "interrupt") return selection.result;
      const { uids } = selection;

      return run(async () => {
        if (uids.length > 0) {
          await imap.markEmails(args.folder || "INBOX", uids, args.flags, action);
        }
        return structured({
          status: "updated" as const,
          uids,
          count: uids.length,
          flags: args.flags,
          action,
        });
      });
    },
  },
  {
    name: "archive_email",
    title: "Archive Email",
    description:
      "Mark emails read and move them to the archive folder in one step, either the ones named by uids or every one matching a query (the same filters as search_emails). The archive is the folder the server flags as \\Archive; a folder that is only named Archive is not used. With a query, dryRun reports the match count and a sample without changing anything; a query matching many messages asks the user to confirm with the count first.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Source IMAP folder. Defaults to INBOX." },
        uids: UIDS_PROP("UIDs of emails to archive. Give this or query."),
        query: QUERY_PROP,
        dryRun: DRY_RUN_PROP,
      },
    },
    outputSchema: archiveResultSchema,
    handler: async (args: BulkSelector, { imap }, ctx) => {
      const folder = args.folder || "INBOX";
      // Resolved first: with no archive folder there is nothing to preview
      // either, and the caller should learn that before anything else.
      let archive: string;
      try {
        archive = await imap.getSpecialUseFolder("\\Archive");
      } catch (err) {
        return toolError(err);
      }
      if (archive === folder) {
        return invalid(`${folder} is the archive folder already`);
      }
      const selection = await selectMessages(args, imap, ctx, {
        key: "confirm_archive_email",
        title: "Archive them?",
        prompt: (count, from) =>
          `Mark read and archive ${emails(count)} matching the query from ${from} to ${archive}?`,
      });
      if (selection.status === "interrupt") return selection.result;
      const { uids } = selection;

      return run(async () => {
        if (uids.length > 0) await imap.archiveEmails(folder, uids, archive);
        return structured({
          status: "archived" as const,
          uids,
          count: uids.length,
          destination: archive,
        });
      });
    },
  },
  {
    name: "delete_email",
    title: "Delete Email",
    description:
      "Delete one or more emails. Moves to Trash by default, or permanently deletes if specified. A permanent delete asks the user to confirm first.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        folder: FOLDER_PROP,
        uids: UIDS_PROP("UIDs of emails to delete."),
        permanent: {
          type: "boolean",
          description: "If true, permanently delete instead of moving to Trash. Defaults to false.",
        },
      },
      required: ["uids"],
    },
    outputSchema: deleteResultSchema,
    handler: async (
      args: { folder?: string; uids: number[]; permanent?: boolean },
      { imap },
      ctx,
    ) => {
      if (!Array.isArray(args.uids) || args.uids.length === 0) {
        return invalid("uids must be a non-empty array of message UIDs");
      }
      const permanent = args.permanent || false;

      // A Trash move is recoverable; an expunge is not.
      if (permanent) {
        const gate = confirmDestructive(
          ctx,
          "confirm_delete_email",
          `Permanently delete ${args.uids.length} email(s) from ${args.folder || "INBOX"}? They cannot be recovered.`,
          { title: "Delete them?" },
        );
        if (gate.status === "interrupt") return gate.result;
      }

      return run(async () => {
        await imap.deleteEmails(args.folder || "INBOX", args.uids, permanent);
        return structured({
          status: permanent ? ("permanently_deleted" as const) : ("moved_to_trash" as const),
          uids: args.uids,
        });
      });
    },
  },
  {
    name: "list_folders",
    title: "List Folders",
    description:
      "List all IMAP folders with their paths and special-use flags (Inbox, Sent, Trash, etc.).",
    annotations: READ_ONLY,
    inputSchema: { type: "object", properties: {} },
    outputSchema: folderListSchema,
    handler: (_args: Record<string, never>, { imap }) =>
      run(async () => structured({ folders: await imap.listFolders() })),
  },
  {
    name: "create_folder",
    title: "Create Folder",
    description: "Create a new IMAP folder.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Folder path to create (e.g., 'Projects/Work')." },
      },
      required: ["path"],
    },
    outputSchema: createFolderResultSchema,
    handler: (args: { path: string }, { imap }) =>
      run(async () => {
        await imap.createFolder(args.path);
        return structured({ status: "created" as const, path: args.path });
      }),
  },
  {
    name: "rename_folder",
    title: "Rename Folder",
    description:
      "Rename an IMAP folder, or move it in the hierarchy by giving a newPath under a different parent. Child folders move with it. Renaming INBOX is special-cased by IMAP: the server moves INBOX's messages into the new folder and leaves an empty INBOX behind, and INBOX's children do not follow. The server may normalise the path it reports back, so use the returned newPath rather than assuming the requested one.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      // Not idempotent: the second call finds nothing at the old path and fails.
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Existing folder path to rename (e.g., 'Projects/Work').",
        },
        newPath: {
          type: "string",
          description:
            "New folder path. A path under a different parent moves the folder there, creating the parent only if the server does so implicitly — call create_folder first if it does not.",
        },
      },
      required: ["path", "newPath"],
    },
    outputSchema: renameFolderResultSchema,
    handler: (args: { path: string; newPath: string }, { imap }) =>
      run(async () => {
        // Checked before connecting: a blank path is a RENAME the server would
        // answer with a protocol error naming neither argument, and IMAP has no
        // way to express "rename to nothing".
        const path = typeof args.path === "string" ? args.path.trim() : "";
        const newPath = typeof args.newPath === "string" ? args.newPath.trim() : "";
        if (!path) return invalid("path must be a non-empty folder path");
        if (!newPath) return invalid("newPath must be a non-empty folder path");
        if (path === newPath) {
          return invalid(`newPath is already the folder's path: ${path}`);
        }
        const renamed = await imap.renameFolder(path, newPath);
        return structured({ status: "renamed" as const, ...renamed });
      }),
  },
  {
    name: "delete_folder",
    title: "Delete Folder",
    description:
      "Delete an IMAP folder and every message in it. This is irreversible — the messages are not moved to Trash — so the tool asks the user to confirm first, naming the folder and how many messages it holds. INBOX cannot be deleted. Whether a folder with sub-folders can be deleted is up to the server; many refuse, so delete or move the children first.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      // A second call finds nothing to delete and fails, but the account ends
      // up in the same state either way.
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Folder path to delete (e.g., 'Projects/Work')." },
      },
      required: ["path"],
    },
    outputSchema: deleteFolderResultSchema,
    handler: async (args: { path: string }, { imap }, ctx) => {
      const path = typeof args.path === "string" ? args.path.trim() : "";
      if (!path) return invalid("path must be a non-empty folder path");
      // RFC 3501 §6.3.4 makes deleting INBOX an error, and a server's reply to
      // it is a bare NO. Rejecting here spends no confirmation on a request
      // that was never going to succeed.
      if (path.toUpperCase() === "INBOX") {
        return invalid("INBOX cannot be deleted — IMAP reserves it");
      }

      // STATUS before the gate so the prompt says what is actually at stake:
      // "delete Projects/Work" and "delete Projects/Work and its 412 messages"
      // are different decisions. A folder the server will not count is still
      // worth confirming, so a failure here is not fatal — the delete itself
      // raises the real error.
      let messages: number | undefined;
      try {
        messages = (await imap.getFolderStatus(path)).total;
      } catch {
        messages = undefined;
      }

      const gate = confirmDestructive(
        ctx,
        "confirm_delete_folder",
        `Delete the folder ${path}${
          messages === undefined ? "" : ` and the ${messages} message(s) in it`
        }? This cannot be undone — the messages do not go to Trash.`,
        { title: "Delete the folder?" },
      );
      if (gate.status === "interrupt") return gate.result;

      return run(async () => {
        await imap.deleteFolder(path);
        return structured({
          status: "deleted" as const,
          path,
          ...(messages === undefined ? {} : { messages }),
        });
      });
    },
  },
  {
    name: "download_attachment",
    title: "Download Attachment",
    description:
      "Download a specific attachment from an email. Returns the bytes as an embedded binary resource; structured output carries the filename, content type and size.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        folder: FOLDER_PROP,
        uid: { type: "number", description: "UID of the email containing the attachment." },
        partId: {
          type: "string",
          description: "MIME part ID of the attachment (from get_email attachment metadata).",
        },
      },
      required: ["uid", "partId"],
    },
    outputSchema: attachmentSchema,
    handler: (args: { folder?: string; uid: number; partId: string }, { imap }) =>
      run(async () => {
        const folder = args.folder || "INBOX";
        const limit = maxInlineBytes();
        const attachment = await imap.downloadAttachment(folder, args.uid, args.partId, limit);
        const uri = attachmentUri(folder, args.uid, args.partId);
        const structuredContent = {
          filename: attachment.filename,
          contentType: attachment.contentType,
          size: attachment.size,
          uri,
          embedded: !attachment.oversized,
        };

        if (attachment.oversized) {
          // A link, not the bytes: base64 for a payload this size would be a
          // third larger again, and most clients put a tool result straight
          // into the model's context. The bytes stay one resources/read away.
          // A download the ceiling cut short only knows the part is larger.
          const howBig = attachment.sizeIsLowerBound
            ? `larger than the ${formatBytes(limit)} inline limit`
            : `${formatBytes(attachment.size)}, over the ${formatBytes(limit)} inline limit`;
          return {
            content: [
              {
                type: "text",
                text:
                  `${attachment.filename} is ${howBig}, so it was not embedded. Fetch the bytes ` +
                  `with resources/read on ${uri}, or raise EMAIL_MAX_INLINE_BYTES.`,
              },
              {
                type: "resource_link",
                uri,
                name: attachment.filename,
                mimeType: attachment.contentType,
                // A size the download cut short is only a lower bound; leave it out.
                ...(attachment.sizeIsLowerBound ? {} : { size: attachment.size }),
              },
            ],
            structuredContent,
          };
        }

        return {
          // The bytes ride in the resource block only — repeating the base64 in
          // structuredContent would double the response. Same reasoning as
          // get_email_raw below.
          content: [
            {
              type: "resource",
              resource: {
                uri,
                mimeType: attachment.contentType,
                blob: attachment.content.toString("base64"),
              },
            },
          ],
          structuredContent,
        };
      }),
  },
  {
    name: "get_email_raw",
    title: "Get Raw Email",
    description:
      "Export an email as raw .eml (RFC 822 source). Useful for archival or forwarding. The source is returned as an embedded message/rfc822 resource.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        folder: FOLDER_PROP,
        uid: { type: "number", description: "UID of the email to export." },
      },
      required: ["uid"],
    },
    outputSchema: rawEmailSchema,
    handler: (args: { folder?: string; uid: number }, { imap }) =>
      run(async () => {
        const folder = args.folder || "INBOX";
        const limit = maxInlineBytes();
        const raw = await imap.fetchRawEmail(folder, args.uid, limit);
        const uri = rawEmailUri(folder, args.uid);
        // `oversized` is the union's discriminant, so the branch below and the
        // flag here cannot disagree about what the caller was handed.
        const structuredContent = {
          uid: args.uid,
          folder,
          size: raw.size,
          uri,
          embedded: !raw.oversized,
        };

        if (raw.oversized) {
          return {
            content: [
              {
                type: "text",
                text:
                  `The source of UID ${args.uid} is ${formatBytes(raw.size)}, over the ` +
                  `${formatBytes(limit)} inline limit, so it was not embedded. Fetch it with ` +
                  `resources/read on ${uri}, or raise EMAIL_MAX_INLINE_BYTES.`,
              },
              {
                type: "resource_link",
                uri,
                name: `${args.uid}.eml`,
                mimeType: "message/rfc822",
                size: raw.size,
              },
            ],
            structuredContent,
          };
        }

        return {
          // The source rides in the resource block rather than being repeated
          // in both `content` and `structuredContent` — .eml payloads are large.
          content: [
            {
              type: "resource",
              resource: { uri, mimeType: "message/rfc822", text: raw.source },
            },
          ],
          structuredContent,
        };
      }),
  },
  {
    name: "get_folder_status",
    title: "Get Folder Status",
    description:
      "Get total and unread message counts for a folder via IMAP STATUS (single round-trip, no payload).",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        folder: { type: "string", description: "IMAP folder path. Defaults to INBOX." },
      },
    },
    outputSchema: folderStatusSchema,
    handler: (args: { folder?: string }, { imap }) =>
      run(async () => structured(await imap.getFolderStatus(args.folder || "INBOX"))),
  },
  {
    name: "update_draft",
    title: "Update Draft",
    description:
      "Change an existing draft in place: its recipients, subject, body or attachments. Only the fields given change. The draft keeps its From, Reply-To, threading headers (a reply draft stays a reply), attachments, any calendar invitation, and read-receipt and priority headers; other headers a mail client added for its own use are not carried over. A new markdown, text or html replaces the whole body: markdown gives both an HTML and a plain-text part, while text or html alone gives only that part, so give both to keep both. The draft is saved as a new message under a new UID, which is returned, and the old copy is removed — atomically where the server supports IMAP REPLACE, otherwise only after the new version is safely saved. Use this rather than saving a new draft and deleting the old one. No confirmation is needed: nothing is sent, and no content is lost.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "number", description: "UID of the draft to change." },
        folder: {
          type: "string",
          description:
            "IMAP folder containing the draft. Defaults to the server's Drafts folder. A message outside it must carry the \\Draft flag.",
        },
        to: {
          type: "array",
          items: { type: "string" },
          description: "New To list, replacing the draft's. Omit to keep it.",
        },
        cc: {
          type: "array",
          items: { type: "string" },
          description: "New CC list, replacing the draft's. Omit to keep it; [] clears it.",
        },
        bcc: {
          type: "array",
          items: { type: "string" },
          description: "New BCC list, replacing the draft's. Omit to keep it; [] clears it.",
        },
        subject: { type: "string", description: "New subject. Omit to keep it." },
        markdown: {
          ...MARKDOWN_PROP,
          description: `New body in Markdown, replacing the whole body. ${MARKDOWN_PROP.description.replace(/^Body written in Markdown /, "Markdown ")}`,
        },
        text: {
          type: "string",
          description:
            "New plain text body. Giving text or html replaces the whole body: a part not given is dropped rather than left saying something else.",
        },
        html: {
          type: "string",
          description: "New HTML body. See text: give both to keep a two-part body.",
        },
        attachments: {
          ...ATTACHMENTS_PROP,
          description:
            "New attachments, replacing all of the draft's. Omit to keep them; [] removes them.",
        },
      },
      required: ["uid"],
    },
    outputSchema: updateDraftResultSchema,
    handler: (
      args: {
        uid: number;
        folder?: string;
        to?: string[] | string;
        cc?: string[] | string;
        bcc?: string[] | string;
        subject?: string;
        markdown?: string;
        text?: string;
        html?: string;
        attachments?: Attachment[];
      },
      { imap, smtp },
    ) =>
      run(async () => {
        const list = (value: string[] | string | undefined): string[] | undefined =>
          value == null ? undefined : Array.isArray(value) ? value : [value];
        const to = list(args.to);
        const cc = list(args.cc);
        const bcc = list(args.bcc);
        const conflict = markdownConflict(args);
        if (conflict) return conflict;
        const rendered = args.markdown === undefined ? undefined : markdownBodies(args.markdown);
        const bodyText = rendered?.text ?? args.text;
        const bodyHtml = rendered?.html ?? args.html;
        const bodyGiven = bodyText !== undefined || bodyHtml !== undefined;

        if (
          [to, cc, bcc, args.subject, args.attachments].every((v) => v === undefined) &&
          !bodyGiven
        ) {
          return invalid(
            "nothing to change — pass at least one of to, cc, bcc, subject, markdown, text, html or attachments",
          );
        }

        // Resolved before IMAP is touched: a bad attachment is the request
        // being wrong, and should not cost a fetch to find out.
        let attachments: ResolvedAttachment[] | undefined;
        try {
          attachments = args.attachments?.map((att) => {
            const resolved = resolveAttachment(att);
            if (resolved.path) assertAttachmentPathAllowed(resolved.path);
            return resolved;
          });
        } catch (err) {
          return invalid(err instanceof Error ? err.message : String(err));
        }

        const draftsFolder = await specialUseFolder(imap, "\\Drafts");
        const folder = args.folder || draftsFolder;
        if (!folder) {
          return fail("FOLDER_NOT_FOUND", "No Drafts folder found — pass folder explicitly");
        }

        const draft = await imap.fetchDraft(folder, args.uid);
        // Rewriting a received message would drop its Received, DKIM and
        // other headers for good. A draft is either flagged as one or lives in
        // Drafts, where some clients save without the flag.
        const isDraft = draft.flags.some((flag) => flag.toLowerCase() === "\\draft");
        if (!isDraft && folder !== draftsFolder) {
          return invalid(
            `UID ${args.uid} in ${folder} is not a draft (no \\Draft flag, and ${folder} is not the Drafts folder) — update_draft only rewrites drafts`,
          );
        }

        // Two mailparser defaults would change the draft. It rewrites an inline
        // image's `cid:` reference into a data: URI, baking every image into
        // the HTML a second time; and it makes up a text body from the HTML
        // when there is none, giving an HTML-only draft a part it never had.
        const mail = await simpleParser(draft.source, {
          keepCidLinks: true,
          skipHtmlToText: true,
        });
        const parts = parsedDraftParts(mail);
        const fromEntry = mail.from?.value?.[0];
        const from =
          (fromEntry && headerAddress(fromEntry)) ??
          smtp.formatFromHeader(smtp.resolveFromAddress());
        const references = mail.references
          ? Array.isArray(mail.references)
            ? mail.references
            : [mail.references]
          : undefined;

        const messageOptions: ComposeOptions = {
          from,
          to: to ?? parsedAddresses(mail.to),
          cc: cc ?? parsedAddresses(mail.cc),
          bcc: bcc ?? parsedAddresses(mail.bcc),
          replyTo: parsedAddresses(mail.replyTo),
          subject: args.subject ?? mail.subject ?? "",
          text: bodyGiven ? bodyText : mail.text || undefined,
          html: bodyGiven ? bodyHtml : mail.html || undefined,
          attachments: attachments ?? parts.attachments,
          // An invitation is part of the body, not an attachment: replacing the
          // attachments keeps it.
          icalEvent: parts.icalEvent,
          headers: carriedHeaders(mail),
          inReplyTo: mail.inReplyTo || undefined,
          references,
        };

        // Bcc stays in the saved message so send_draft can still deliver to it.
        const raw = await smtp.composeRawMessage(messageOptions, { keepBcc: true });
        const messageId = headerMessageId(raw) ?? "";
        const replaced = await imap.replaceDraft(
          folder,
          args.uid,
          raw,
          draftFlags(draft.flags),
          messageId,
        );
        if (!replaced.previousRemoved) {
          console.error(
            `[email-mcp] update_draft saved UID ${replaced.uid ?? "?"} but UID ${args.uid} is still in ${folder}`,
          );
        }

        return structured({
          status: "updated" as const,
          uid: replaced.uid,
          folder,
          messageId,
          previousUid: args.uid,
          previousRemoved: replaced.previousRemoved,
        });
      }),
  },
  {
    name: "send_draft",
    title: "Send Draft",
    description:
      "Send an existing email draft from the Drafts folder. Fetches the draft's raw RFC 822 source, sends it via SMTP, copies it to the Sent folder, and removes it from Drafts. Asks the user to confirm before sending. The draft must already exist — use send_email with saveToDrafts: true to create one.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "number", description: "UID of the draft email in the Drafts folder." },
        folder: {
          type: "string",
          description: "IMAP folder containing the draft. Defaults to the server's Drafts folder.",
        },
      },
      required: ["uid"],
    },
    outputSchema: sendResultSchema,
    handler: async (args: { uid: number; folder?: string }, { imap, smtp }, ctx) =>
      run(async () => {
        const draftFolder = args.folder || (await imap.getSpecialUseFolder("\\Drafts"));

        // Fetch raw source. A draft another client saved may lack a Message-ID;
        // add one so the sent copy, the Sent copy and the reported ID agree (#130).
        //
        // Read before asking, so the question can name the draft by what is in
        // it rather than its UID (#199). A UID's content never changes —
        // update_draft replaces the message under a new UID — so a draft edited
        // between the question and the retry fails as not found rather than
        // sending something the user did not see.
        const rawSource = ensureMessageId(
          await imap.fetchRawSource(draftFolder, args.uid),
          smtp.config.smtp.user,
        );

        // Parse headers for SMTP envelope
        // Only addresses, subject and attachments are read below: skip the body
        // conversions, whose link detection is quadratic in long plain text.
        const parsed = await simpleParser(rawSource, {
          skipTextToHtml: true,
          skipHtmlToText: true,
          keepCidLinks: true,
        });
        const toAddrs = addressesOf(parsed.to);
        const ccAddrs = addressesOf(parsed.cc);
        const bccAddrs = addressesOf(parsed.bcc);

        const allRecipients = [...toAddrs, ...ccAddrs, ...bccAddrs];
        if (allRecipients.length === 0) {
          return invalid("Draft has no recipients — cannot send");
        }

        const gate = confirmDestructive(
          ctx,
          "confirm_send_draft",
          `Send ${describeDraft(parsed, toAddrs, ccAddrs, bccAddrs)}? Once sent it can't be recalled.`,
          { title: "Send it?" },
        );
        if (gate.status === "interrupt") return gate.result;

        // Send via SMTP. The envelope still carries bccAddrs (via
        // allRecipients) so the MTA delivers to them, but the Bcc header
        // itself must not go out on the wire — strip it from the
        // transmitted copy while keeping rawSource intact for the Sent
        // folder append below (so the sender keeps a record of who was bcc'd).
        const envelope = {
          from: smtp.config.smtp.user,
          to: allRecipients,
        };
        const sendResult = await smtp.sendRawMessage(stripBccHeader(rawSource), envelope);

        const archive = await archiveSent({ imap, smtp }, rawSource);

        // Delete draft (permanently — not move to Trash). The message is
        // already sent: a failure here must not read as a failed send, or the
        // caller may send it again.
        try {
          await imap.deleteEmails(draftFolder, [args.uid], true);
        } catch (deleteError) {
          console.error("[email-mcp] Sent, but could not delete the draft:", deleteError);
        }

        return structured({
          status: "sent" as const,
          messageId: sendResult.messageId,
          ...archive,
        });
      }),
  },
];

/** The bare addresses in a parsed address header, in order. */
function addressesOf(header: AddressObject | AddressObject[] | undefined): string[] {
  return (Array.isArray(header) ? header : header ? [header] : [])
    .flatMap((addr) => addr.value)
    .map((a) => a.address)
    .filter((a): a is string => !!a);
}

/**
 * A draft as a person would recognise it: its subject, who it goes to and what
 * is attached. `"Re: Report" to a@x, cc b@y, with 1 attachment (r.pdf, 4.6 MB)`.
 */
function describeDraft(parsed: ParsedMail, to: string[], cc: string[], bcc: string[]): string {
  const subject = parsed.subject ? `"${promptText(parsed.subject)}"` : "the draft with no subject";
  const parts = [`${subject} to ${to.length > 0 ? to.join(", ") : "no one directly"}`];
  if (cc.length > 0) parts.push(`cc ${cc.join(", ")}`);
  if (bcc.length > 0) parts.push(`bcc ${bcc.join(", ")}`);
  // Everything that is sent is named, except images the body itself displays.
  // Disposition alone is not enough: a PDF marked inline still goes out.
  const files = parsed.attachments.filter(
    (a) => !(a.related && a.contentType.startsWith("image/")),
  );
  if (files.length > 0) {
    const listed = files
      .map((a) => `${a.filename ? promptText(a.filename) : "unnamed"}, ${formatBytes(a.size)}`)
      .join("; ");
    parts.push(`with ${files.length} attachment${files.length === 1 ? "" : "s"} (${listed})`);
  }
  return parts.join(", ");
}

function stripBccHeader(raw: Buffer): Buffer {
  const str = raw.toString("latin1");
  const sep = str.indexOf("\r\n\r\n");
  if (sep === -1) return raw;
  const headers = str.slice(0, sep + 2).replace(/^bcc:[^\r\n]*(?:\r\n[ \t][^\r\n]*)*\r\n/gim, "");
  return Buffer.from(headers + str.slice(sep + 2), "latin1");
}
