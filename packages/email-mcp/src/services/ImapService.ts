import {
  type EmailConfig,
  EmailError,
  ErrorCode,
  formatInTimezone,
  getTimezone,
  toPimError,
} from "@miguelarios/pim-core";
import { type FetchMessageObject, ImapFlow } from "imapflow";
import type { Attachment, ParsedMail } from "mailparser";
import { uidSort } from "../imapSort.js";
import { type SearchParams, buildSearchCriteria, criteriaForServer } from "../search.js";
import { uidSets } from "../uidSet.js";
import { ImapPool } from "./ImapPool.js";
import { IMAP_TIMEOUTS, guardConnection, outcomeUnknown } from "./imapConnection.js";
import { toImapError } from "./imapErrors.js";
import { parseSource } from "./parseSource.js";
import { parseWithoutAttachments } from "./partialSource.js";

export interface EmailSummary {
  uid: number;
  messageId: string;
  subject: string;
  from: { name?: string; address: string };
  to: Array<{ name?: string; address: string }>;
  date: string;
  flags: string[];
  hasAttachments: boolean;
}

export interface EmailFull extends EmailSummary {
  cc?: Array<{ name?: string; address: string }>;
  /** Present only when the message carries a Reply-To header. */
  replyTo?: Array<{ name?: string; address: string }>;
  /**
   * Present only when the message carries a Bcc header — in practice only for
   * a message this account sent, read back out of Sent or Drafts. A received
   * message never names its blind recipients.
   */
  bcc?: Array<{ name?: string; address: string }>;
  inReplyTo: string | null;
  references: string[];
  textBody?: string;
  htmlBody?: string;
  markdownBody?: string;
  attachments: Array<{
    filename: string;
    contentType: string;
    size: number;
    partId: string;
  }>;
  /** Present only when the message carries `text/calendar` MIME parts. */
  calendarParts?: CalendarPart[];
}

export interface CalendarPart {
  partId: string;
  contentType: string;
  /** iTIP method from the Content-Type parameters, uppercased, e.g. "REQUEST". */
  method: string | null;
  filename: string | null;
  /** Transfer-encoded size on the wire; may differ from `content.length`. */
  size: number;
  /** Decoded iCalendar text; absent when oversized or not correlatable. */
  content?: string;
  /** True when `content` was withheld — fetch via `download_attachment`. */
  truncated?: boolean;
}

/** One message in a thread, tagged with the folder it was found in. */
export interface ThreadMessage extends EmailSummary {
  folder: string;
}

export interface ThreadResult {
  /**
   * The Message-ID the conversation hangs off: the first entry of the anchor's
   * References chain, or the anchor's own id when it starts the thread. Null
   * when the anchor carries neither.
   */
  rootMessageId: string | null;
  /** Oldest first — reading order for a conversation. */
  messages: ThreadMessage[];
}

export interface FolderInfo {
  path: string;
  specialUse?: string;
  delimiter: string;
}

/**
 * How much of an attachment one FETCH asks for. imapflow waits for each chunk
 * before requesting the next, so its 64 KB default costs an 8 MB attachment
 * about 175 round trips; this takes 11. Larger chunks save little more. Under a
 * 256 MB memory limit, 256 KB chunks were killed more often than 64 KB ones;
 * 512 KB and up were not.
 */
const ATTACHMENT_CHUNK_BYTES = 1024 * 1024;
const MIN_ATTACHMENT_CHUNK_BYTES = 64 * 1024;

/** What is known about an attachment without necessarily holding its bytes. */
export interface AttachmentMeta {
  filename: string;
  contentType: string;
  /**
   * Decoded size in bytes: the fetched length when the bytes were read, or an
   * estimate from the part's BODYSTRUCTURE size when they were left on the
   * server. When a ceiling cut the fetch short, it is a lower bound (just over
   * the ceiling).
   */
  size: number;
}

/** The fields of an imapflow BODYSTRUCTURE node this module reads. */
export interface BodyPartNode {
  part?: string;
  type?: string;
  /** Content-ID, angle brackets included. */
  id?: string;
  disposition?: string;
  size?: number;
  encoding?: string;
  parameters?: Record<string, string>;
  dispositionParameters?: Record<string, string>;
  childNodes?: BodyPartNode[];
}

/**
 * A lower bound on a base64 part's decoded size, from its encoded
 * BODYSTRUCTURE size, or undefined when there is no safe bound. 64-character
 * lines plus CRLF carry 48 bytes per 66 (the densest common wrapping carries
 * 57 per 78), so 8/11 never overstates a part wrapped at 64 or more, minus at
 * most two bytes of padding. It is only used to refuse without downloading,
 * so it must never overstate: quoted-printable and 7bit/8bit are left to the
 * download limiter, since their encoded size can be up to three times the
 * decoded one.
 */
function decodedSizeLowerBound(node: BodyPartNode): number | undefined {
  if (typeof node.size !== "number") return undefined;
  if (node.encoding?.toLowerCase() !== "base64") return undefined;
  return Math.max(0, Math.floor((node.size * 8) / 11) - 2);
}

/**
 * With a ceiling, a chunk is just big enough that any base64 attachment within
 * it arrives in one FETCH (1.37x its decoded size, line breaks included), so a
 * part refused for being too large does not cost a full-size chunk first.
 */
function chunkSizeUnder(maxBytes: number): number {
  return Math.min(
    ATTACHMENT_CHUNK_BYTES,
    Math.max(MIN_ATTACHMENT_CHUNK_BYTES, Math.ceil(maxBytes * 1.5)),
  );
}

function partFilename(node: BodyPartNode): string | undefined {
  return node.dispositionParameters?.filename || node.parameters?.name || undefined;
}

/** An attachment whose bytes were fetched. */
export interface AttachmentBytes extends AttachmentMeta {
  oversized: false;
  content: Buffer;
}

/**
 * An attachment deliberately left on the server because it exceeded the
 * caller's `maxBytes`. Its bytes remain reachable through `resources/read` on
 * the matching `imap://` URI.
 */
export interface AttachmentTooLarge extends AttachmentMeta {
  oversized: true;
  content?: undefined;
  /** Set when the download was cut at the ceiling, so `size` is a lower bound. */
  sizeIsLowerBound?: true;
}

export type AttachmentDownload = AttachmentBytes | AttachmentTooLarge;

/** A message source that was fetched. */
export interface RawEmailSource {
  size: number;
  oversized: false;
  source: string;
}

/** A message source left on the server for exceeding the caller's `maxBytes`. */
export interface RawEmailTooLarge {
  size: number;
  oversized: true;
  source?: undefined;
}

export type RawEmailResult = RawEmailSource | RawEmailTooLarge;

/** A message's source and flags, as update_draft reads a draft. */
export interface DraftSource {
  source: Buffer;
  flags: string[];
}

/** How a draft was swapped for its new version. */
export interface DraftReplacement {
  /** The new version's UID; null when the server gave no way to learn it. */
  uid: number | null;
  /** False when the old version could not be removed and is still there. */
  previousRemoved: boolean;
  /** True when the server swapped them in one command (RFC 8508 REPLACE). */
  atomic: boolean;
}

export interface SearchOptions {
  limit?: number;
  offset?: number;
  sortBy?: "date" | "from" | "subject";
  sortOrder?: "asc" | "desc";
}

/** Unused connections kept open for later reads, unless `IMAP_POOL_SIZE` says otherwise. */
const DEFAULT_POOL_SIZE = 3;

/**
 * `0` makes every read log in for itself; an unparseable value falls back to
 * the default. Low by default because servers cap connections per user, shared
 * with every other mail client the user runs.
 */
function poolSize(): number {
  const raw = process.env.IMAP_POOL_SIZE;
  if (raw === undefined || raw.trim() === "") return DEFAULT_POOL_SIZE;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_POOL_SIZE;
}

/**
 * How much of a message `fetchEmail` reads first. Nearly all mail fits, and so
 * takes one round trip as it would if read whole. Below this size, reading the
 * attachments too costs little more than the round trip that could avoid it.
 */
export const FIRST_SLICE_BYTES = 512 * 1024;

export class ImapService {
  private config: EmailConfig;
  private timezone: string;
  private pool: ImapPool;

  constructor(
    config: EmailConfig,
    private timeouts = IMAP_TIMEOUTS,
  ) {
    this.config = config;
    this.timezone = getTimezone();
    this.pool = new ImapPool(
      // A kept connection gets a new SELECT when it is next used, so IDLE would
      // tell it nothing, and leaving IDLE costs a round trip.
      () => this.createClient({ disableAutoIdle: true }),
      poolSize(),
    );
  }

  /** Closes the connections kept for later reads, at shutdown. */
  close(): void {
    this.pool.close();
  }

  private createClient(options: { disableAutoIdle?: boolean } = {}): ImapFlow {
    const client = new ImapFlow({
      host: this.config.imap.host,
      port: this.config.imap.port,
      secure: this.config.imap.secure,
      auth: {
        user: this.config.imap.user,
        pass: this.config.imap.pass,
      },
      logger: false,
      ...this.timeouts,
      ...options,
    });
    return guardConnection(client, this.timeouts.socketTimeout);
  }

  /** One message's BODYSTRUCTURE node for `partId`, on an open, locked client. */
  private async findBodyPart(
    client: ImapFlow,
    uid: number,
    partId: string,
  ): Promise<BodyPartNode | undefined> {
    const msg = await client.fetchOne(String(uid), { bodyStructure: true }, { uid: true });
    if (!msg) return undefined;
    return findPartNode(msg.bodyStructure as BodyPartNode | undefined, partId);
  }

  async listFolders(): Promise<FolderInfo[]> {
    try {
      return await this.pool.read(undefined, async (client) => {
        const mailboxes = await client.list();
        return mailboxes.map((mb) => ({
          path: mb.path,
          specialUse: mb.specialUse || undefined,
          delimiter: mb.delimiter,
        }));
      });
    } catch (error) {
      throw toImapError(error);
    }
  }

  async searchEmails(
    folder: string,
    params: SearchParams = {},
    options: SearchOptions = {},
  ): Promise<EmailSummary[]> {
    const built = buildSearchCriteria(params, this.timezone);
    try {
      return await this.pool.read(folder, async (client) => {
        const criteria = criteriaForServer(built, client.capabilities.has("WITHIN"), this.timezone);
        const lock = await client.getMailboxLock(folder);
        try {
          const offset = options.offset ?? 0;
          const limit = options.limit ?? 50;
          const sortBy = options.sortBy ?? "date";
          const sortOrder = options.sortOrder ?? "desc";

          // Preferred path: the server orders the whole result set, so the page
          // is exact however large the folder is, and only that page's envelopes
          // come across the wire. Returns null on a server without SORT, or one
          // that rejects the command, and the client-side path below takes over.
          const sorted = await this.sortedUids(client, criteria, sortBy, sortOrder);
          if (sorted) {
            const page = sorted.slice(offset, offset + limit);
            if (page.length === 0) return [];
            const summaries = await this.fetchSummaries(client, page);
            // FETCH streams in sequence order, not in the order of the UID set
            // it was given, so the server's ordering has to be reapplied.
            const rank = new Map(page.map((uid, index) => [uid, index]));
            return summaries.sort((a, b) => (rank.get(a.uid) ?? 0) - (rank.get(b.uid) ?? 0));
          }

          const uids = await this.searchUids(client, criteria);

          if (uids.length === 0) return [];

          if (uids.length <= 1000) {
            // Tier 1: fetch all envelopes, sort, paginate
            const allSummaries = await this.fetchSummaries(client, uids);
            allSummaries.sort((a, b) => compareSummaries(a, b, sortBy, sortOrder));
            return allSummaries.slice(offset, offset + limit);
          }
          // Tier 2: reverse UIDs (approximate newest-first), slice, fetch, sort page
          // Note: for non-date sortBy, sort is best-effort (within page only)
          uids.reverse();
          const fetchUids = uids.slice(offset, offset + limit);
          const summaries = await this.fetchSummaries(client, fetchUids);
          return summaries.sort((a, b) => compareSummaries(a, b, sortBy, sortOrder));
        } finally {
          lock.release();
        }
      });
    } catch (error) {
      throw toImapError(error, folder);
    }
  }

  /**
   * Every UID matching `criteria`, in no particular order.
   *
   * imapflow's search() accepts a single SearchObject, not an array. When
   * buildSearchCriteria returns an array (duplicate keys like multiple
   * subject tokens), each is searched separately and the results intersected.
   */
  private async searchUids(client: ImapFlow, criteria: unknown): Promise<number[]> {
    if (Array.isArray(criteria)) {
      const uidSets = await Promise.all(
        criteria.map((c) => client.search(c as any, { uid: true })),
      );
      const firstSet = new Set(uidSets[0] || []);
      for (let i = 1; i < uidSets.length; i++) {
        const nextSet = new Set(uidSets[i] || []);
        for (const uid of firstSet) {
          if (!nextSet.has(uid)) firstSet.delete(uid);
        }
      }
      return [...firstSet];
    }
    const searchResult = await client.search(criteria as any, { uid: true });
    return searchResult || [];
  }

  /**
   * Resolves a search to the full set of UIDs it matches, for a bulk action,
   * plus the newest `sampleSize` of them as summaries for a dry run.
   *
   * Unlike {@link searchEmails} this is not paged: a bulk action has to act
   * on everything the query names, so every UID comes back. Only the sample
   * costs a FETCH.
   */
  async matchEmails(
    folder: string,
    params: SearchParams,
    sampleSize = 0,
  ): Promise<{ uids: number[]; sample: EmailSummary[] }> {
    const built = buildSearchCriteria(params, this.timezone);
    try {
      return await this.pool.read(folder, async (client) => {
        const criteria = criteriaForServer(built, client.capabilities.has("WITHIN"), this.timezone);
        const lock = await client.getMailboxLock(folder);
        try {
          const uids = (await this.searchUids(client, criteria)).sort((a, b) => a - b);
          if (sampleSize <= 0 || uids.length === 0) return { uids, sample: [] };

          // Newest first, by the server's date order where it has SORT, and by
          // UID (arrival order) where it does not.
          const ordered =
            (await this.sortedUids(client, criteria, "date", "desc")) ?? [...uids].reverse();
          const page = ordered.slice(0, sampleSize);
          const rank = new Map(page.map((uid, index) => [uid, index]));
          const sample = (await this.fetchSummaries(client, page)).sort(
            (a, b) => (rank.get(a.uid) ?? 0) - (rank.get(b.uid) ?? 0),
          );
          return { uids, sample };
        } finally {
          lock.release();
        }
      });
    } catch (error) {
      throw toImapError(error, folder);
    }
  }

  /**
   * The result set in the server's own order, or null when SORT is not
   * available.
   *
   * A criteria array means the search had duplicate keys (several subject
   * tokens, say) that IMAP cannot express in one command, so each is sorted
   * separately and intersected. The first result's order is kept: every list
   * is ordered the same way, so filtering one by membership in the others
   * preserves it.
   */
  private async sortedUids(
    client: ImapFlow,
    criteria: unknown,
    sortBy: "date" | "from" | "subject",
    sortOrder: "asc" | "desc",
  ): Promise<number[] | null> {
    const criteriaList = Array.isArray(criteria) ? criteria : [criteria];
    const results = await Promise.all(
      criteriaList.map((one) => uidSort(client, one, sortBy, sortOrder)),
    );
    if (results.some((result) => result === null)) return null;

    const [first, ...rest] = results as number[][];
    if (rest.length === 0) return first;
    const common = rest.map((list) => new Set(list));
    return first.filter((uid) => common.every((set) => set.has(uid)));
  }

  private async fetchSummaries(client: ImapFlow, uids: number[]): Promise<EmailSummary[]> {
    const summaries: EmailSummary[] = [];
    const uidRange = uids.join(",");

    for await (const msg of client.fetch(
      uidRange,
      {
        envelope: true,
        flags: true,
        bodyStructure: true,
        uid: true,
      },
      { uid: true },
    )) {
      if (isFlagUpdate(msg)) continue;
      summaries.push(this.toSummary(msg));
    }
    return summaries;
  }

  /** Builds an {@link EmailSummary} from one FETCH response. */
  private toSummary(msg: any): EmailSummary {
    const envelope = msg.envelope ?? {};
    return {
      uid: msg.uid,
      messageId: envelope.messageId || "",
      subject: envelope.subject || "",
      from: envelope.from?.[0]
        ? {
            name: envelope.from[0].name,
            address: envelope.from[0].address || "",
          }
        : { address: "unknown" },
      to: (envelope.to || []).map((a: any) => ({
        name: a.name,
        address: a.address || "",
      })),
      date: envelope.date ? formatInTimezone(envelope.date.toISOString(), this.timezone) : "",
      flags: [...(msg.flags || [])],
      hasAttachments: hasAttachmentParts(msg.bodyStructure),
    };
  }

  /**
   * Assembles the conversation an anchor message belongs to.
   *
   * Two mechanisms, in order of preference. A server advertising OBJECTID or
   * X-GM-EXT-1 assigns every message a thread id and will answer a SEARCH on
   * it with the whole conversation — that is authoritative, and it catches
   * replies whose References chain was mangled in transit. Otherwise the
   * chain is walked: RFC 5322 §3.6.4 has every reply carry the root's
   * Message-ID in its References, so one SEARCH for messages that either *are*
   * the root or *cite* it returns the thread.
   *
   * RFC 5256's THREAD command would be the third option, but imapflow exposes
   * no way to issue it.
   */
  async fetchThread(anchorFolder: string, uid: number, folders: string[]): Promise<ThreadResult> {
    try {
      return await this.pool.read(anchorFolder, async (client) => {
        let rootMessageId: string | null;
        let threadId: string | undefined;
        const lock = await client.getMailboxLock(anchorFolder);
        try {
          const anchor = await client.fetchOne(
            String(uid),
            { envelope: true, threadId: true, headers: ["references", "in-reply-to"], uid: true },
            { uid: true },
          );
          if (!anchor) {
            throw new EmailError(`Email UID ${uid} not found`, ErrorCode.EMAIL_NOT_FOUND, uid);
          }
          threadId = anchor.threadId;
          // References[0] is the root. Falling back to In-Reply-To matters:
          // plenty of mailers send a reply with In-Reply-To and no References
          // at all, and anchoring on one of those would otherwise make the
          // reply its own root and lose every ancestor.
          const references = parseMessageIdHeader(anchor.headers, "references");
          const inReplyTo = parseMessageIdHeader(anchor.headers, "in-reply-to");
          rootMessageId = references[0] ?? inReplyTo[0] ?? anchor.envelope?.messageId ?? null;
        } finally {
          lock.release();
        }

        const criteria = threadId
          ? { threadId }
          : rootMessageId
            ? {
                // In-Reply-To as well as References: a reply that cites the root
                // only through In-Reply-To is still part of the conversation.
                or: [
                  { header: { "message-id": rootMessageId } },
                  { header: { references: rootMessageId } },
                  { header: { "in-reply-to": rootMessageId } },
                ],
              }
            : undefined;

        const found: ThreadMessage[] = [];
        if (criteria) {
          for (const folder of folders) {
            // Only the SELECT is forgiving. A folder that cannot be opened —
            // renamed, or never existed — is skipped, since a partial thread is
            // more use than none and the caller chose the list. A failure in the
            // search or the fetch is a different thing entirely, and must not be
            // swallowed into a `count: 0` that reads like an empty thread.
            let folderLock: { release: () => void };
            try {
              folderLock = await client.getMailboxLock(folder);
            } catch (error) {
              // A lost connection fails every folder, not this one.
              if (client.usable === false) throw error;
              continue;
            }
            try {
              const uids = (await client.search(criteria as any, { uid: true })) || [];
              if (uids.length === 0) continue;
              for await (const msg of client.fetch(
                uids.join(","),
                { envelope: true, flags: true, bodyStructure: true, uid: true },
                { uid: true },
              )) {
                if (isFlagUpdate(msg)) continue;
                found.push({ ...this.toSummary(msg), folder });
              }
            } finally {
              folderLock.release();
            }
          }
        }

        // The same message filed in two folders is one message in a conversation.
        // Message-ID is the identity; a message without one keeps its own row,
        // since there is nothing to match it against.
        const seen = new Set<string>();
        const messages = found.filter((msg) => {
          if (!msg.messageId) return true;
          if (seen.has(msg.messageId)) return false;
          seen.add(msg.messageId);
          return true;
        });
        messages.sort((a, b) => {
          const at = new Date(a.date).getTime();
          const bt = new Date(b.date).getTime();
          return (Number.isNaN(at) ? 0 : at) - (Number.isNaN(bt) ? 0 : bt);
        });

        return { rootMessageId, messages };
      });
    } catch (error) {
      if (error instanceof EmailError) throw error;
      throw toImapError(error, anchorFolder);
    }
  }

  /** Parses a message given its first bytes, downloading as much more as that takes. */
  private async parseMessage(
    client: ImapFlow,
    uid: number,
    head: Buffer,
    { size, bodyStructure }: FetchMessageObject,
  ): Promise<ParsedMail> {
    // Also true when the server ignored the range and sent everything.
    if (head.length === size) return parseSource(head, bodyStructure);
    if (size && size > head.length && head.length === FIRST_SLICE_BYTES) {
      const root = bodyStructure as BodyPartNode | undefined;
      const parsed = await parseWithoutAttachments(client, uid, head, size, root);
      if (parsed) return parsed;
    }
    const whole = await client.fetchOne(String(uid), { source: true }, { uid: true });
    if (!whole || !whole.source) {
      throw new EmailError(`Email UID ${uid} not found`, ErrorCode.EMAIL_NOT_FOUND, uid);
    }
    return parseSource(whole.source, bodyStructure);
  }

  async fetchEmail(folder: string, uid: number): Promise<EmailFull> {
    try {
      return await this.pool.read(folder, async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          const fetchResult = await client.fetchOne(
            String(uid),
            {
              source: { start: 0, maxLength: FIRST_SLICE_BYTES },
              size: true,
              bodyStructure: true,
              flags: true,
            },
            { uid: true },
          );
          if (!fetchResult || !fetchResult.source) {
            throw new EmailError(`Email UID ${uid} not found`, ErrorCode.EMAIL_NOT_FOUND, uid);
          }

          const parsed = await this.parseMessage(client, uid, fetchResult.source, fetchResult);
          const replyTo = addressList(parsed.replyTo);
          const bcc = addressList(parsed.bcc);
          const attachmentParts = collectAttachmentParts(fetchResult.bodyStructure);
          const calendarParts = buildCalendarParts(attachmentParts, parsed.attachments ?? []);
          return {
            uid,
            messageId: parsed.messageId || "",
            inReplyTo: parsed.inReplyTo || null,
            references: parsed.references
              ? Array.isArray(parsed.references)
                ? parsed.references
                : [parsed.references]
              : [],
            subject: parsed.subject || "",
            from: parsed.from?.value?.[0]
              ? {
                  name: parsed.from.value[0].name,
                  address: parsed.from.value[0].address || "",
                }
              : { address: "unknown" },
            to: addressList(parsed.to),
            cc: addressList(parsed.cc),
            // Omitted rather than empty: the schema marks both optional, and
            // "no Reply-To header" should not read as "Reply-To: nobody".
            ...(replyTo.length > 0 ? { replyTo } : {}),
            ...(bcc.length > 0 ? { bcc } : {}),
            date: parsed.date ? formatInTimezone(parsed.date.toISOString(), this.timezone) : "",
            flags: [...(fetchResult.flags ?? [])],
            hasAttachments: attachmentParts.length > 0,
            textBody: parsed.text || undefined,
            htmlBody: parsed.html || undefined,
            attachments: attachmentParts.map((att, index) => ({
              filename: att.filename || `attachment-${index}`,
              contentType: att.contentType,
              size: att.size,
              partId: att.part,
            })),
            ...(calendarParts.length > 0 ? { calendarParts } : {}),
          };
        } finally {
          lock.release();
        }
      });
    } catch (error) {
      if (error instanceof EmailError) throw error;
      throw toImapError(error, folder);
    }
  }

  async fetchRawEmail(folder: string, uid: number): Promise<string>;
  async fetchRawEmail(folder: string, uid: number, maxBytes: number): Promise<RawEmailResult>;
  async fetchRawEmail(
    folder: string,
    uid: number,
    maxBytes?: number,
  ): Promise<string | RawEmailResult> {
    try {
      return await this.pool.read(folder, async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          if (maxBytes !== undefined) {
            // RFC822.SIZE is a single cheap FETCH item, so an oversized message
            // is identified without pulling its body across the wire at all.
            const stat = await client.fetchOne(String(uid), { size: true }, { uid: true });
            if (!stat) {
              throw new EmailError(`Email UID ${uid} not found`, ErrorCode.EMAIL_NOT_FOUND, uid);
            }
            if (typeof stat.size === "number" && stat.size > maxBytes) {
              return { size: stat.size, oversized: true };
            }
          }

          const fetchResult = await client.fetchOne(String(uid), { source: true }, { uid: true });
          if (!fetchResult || !fetchResult.source) {
            throw new EmailError(`Email UID ${uid} not found`, ErrorCode.EMAIL_NOT_FOUND, uid);
          }
          const source = fetchResult.source.toString();
          if (maxBytes === undefined) return source;
          // A server that withheld RFC822.SIZE is still held to the ceiling, just
          // after the fetch rather than before it.
          return source.length > maxBytes
            ? { size: source.length, oversized: true }
            : { size: source.length, oversized: false, source };
        } finally {
          lock.release();
        }
      });
    } catch (error) {
      if (error instanceof EmailError) throw error;
      throw toImapError(error, folder);
    }
  }

  /**
   * The error for a COPY or MOVE the server refused. imapflow resolves `false`
   * and keeps the reason (usually `NO [TRYCREATE]`, a missing destination) to
   * itself, so ask STATUS whether the destination exists.
   */
  private async refusedTransfer(
    client: ImapFlow,
    verb: "Copy" | "Move",
    destination: string,
  ): Promise<Error> {
    try {
      await client.status(destination, { messages: true });
    } catch (error) {
      const classified = toImapError(error, destination);
      if (classified.code === ErrorCode.FOLDER_NOT_FOUND) return classified;
    }
    return new EmailError(
      `${verb} to ${destination} failed — the server refused it. Check list_folders for the exact path.`,
      ErrorCode.OPERATION_FAILED,
    );
  }

  /**
   * MOVE, failing loudly. On a server without the MOVE extension imapflow
   * falls back to COPY then delete, and deletes even when the COPY was
   * refused (a missing folder, a full quota, no permission), so that fallback
   * is done here instead: the originals are deleted only after the copy
   * succeeded.
   */
  private async moveOrThrow(
    client: ImapFlow,
    uidRange: string,
    destination: string,
  ): Promise<void> {
    if (!client.capabilities.has("MOVE")) {
      const copied = await client.messageCopy(uidRange, destination, { uid: true });
      if (!copied) throw await this.refusedTransfer(client, "Move", destination);
      try {
        await client.messageDelete(uidRange, { uid: true });
      } catch (error) {
        // Moving again would copy them a second time.
        throw outcomeUnknown(
          toImapError(error),
          `Copied to ${destination}, but the originals may not have been deleted.`,
        );
      }
      return;
    }
    const moved = await client.messageMove(uidRange, destination, { uid: true });
    if (!moved) throw await this.refusedTransfer(client, "Move", destination);
  }

  /**
   * Copies messages, leaving the originals in place.
   *
   * imapflow's `messageCopy` does not throw on a server refusal: its command
   * catches the error, logs a warning, and resolves `false` (and resolves
   * `undefined` when its own preconditions fail). So a missing destination —
   * `NO [TRYCREATE]`, the most likely failure here — would otherwise be
   * indistinguishable from a successful copy on a server without UIDPLUS.
   * Both falsy results are turned back into a thrown error.
   *
   * The UID pairs come from the server's UIDPLUS `COPYUID` response. Without
   * that extension there is no way to learn the new UIDs short of re-searching
   * the destination, so the mapping is absent rather than guessed — the copy
   * did happen.
   */
  async copyEmails(
    folder: string,
    uids: number[],
    destination: string,
  ): Promise<Array<{ uid: number; destinationUid: number }> | undefined> {
    const client = this.createClient();
    try {
      await client.connect();
      const lock = await client.getMailboxLock(folder);
      try {
        const result = await client.messageCopy(uids.join(","), destination, { uid: true });
        if (!result) throw await this.refusedTransfer(client, "Copy", destination);
        if (!result.uidMap) return undefined;
        return [...result.uidMap].map(([uid, destinationUid]) => ({ uid, destinationUid }));
      } finally {
        lock.release();
      }
    } catch (error) {
      if (error instanceof EmailError) throw error;
      throw toImapError(error, folder);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  async moveEmails(folder: string, uids: number[], destination: string): Promise<void> {
    const client = this.createClient();
    try {
      await client.connect();
      const lock = await client.getMailboxLock(folder);
      try {
        for (const set of uidSets(uids)) await this.moveOrThrow(client, set, destination);
      } finally {
        lock.release();
      }
    } catch (error) {
      throw toImapError(error, folder);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  async markEmails(
    folder: string,
    uids: number[],
    flags: string[],
    action: "add" | "remove",
  ): Promise<void> {
    const client = this.createClient();
    try {
      await client.connect();
      const lock = await client.getMailboxLock(folder);
      try {
        for (const set of uidSets(uids)) {
          await this.storeFlags(client, folder, set, flags, action);
        }
      } finally {
        lock.release();
      }
    } catch (error) {
      throw toImapError(error, folder);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  /**
   * Sets or clears flags on one UID set, failing loudly: imapflow resolves
   * `false` rather than throwing when the server refuses a STORE.
   */
  private async storeFlags(
    client: ImapFlow,
    folder: string,
    uidSet: string,
    flags: string[],
    action: "add" | "remove",
  ): Promise<void> {
    const stored =
      action === "add"
        ? await client.messageFlagsAdd(uidSet, flags, { uid: true })
        : await client.messageFlagsRemove(uidSet, flags, { uid: true });
    if (!stored) {
      throw new EmailError(
        `Could not ${action === "add" ? "set" : "clear"} ${flags.join(", ")} in ${folder}: the server refused, or the folder does not allow these flags (see its PERMANENTFLAGS)`,
        ErrorCode.OPERATION_FAILED,
      );
    }
  }

  /**
   * Marks messages read and moves them to `archiveFolder`, on one connection.
   *
   * `\Seen` is stored first, in the source folder, so a message is never in
   * the archive unread. If the move then fails the messages stay where they
   * were, read, and the error says the move failed.
   */
  async archiveEmails(folder: string, uids: number[], archiveFolder: string): Promise<void> {
    const client = this.createClient();
    try {
      await client.connect();
      const lock = await client.getMailboxLock(folder);
      try {
        const sets = uidSets(uids);
        for (const set of sets) await this.storeFlags(client, folder, set, ["\\Seen"], "add");
        for (const set of sets) await this.moveOrThrow(client, set, archiveFolder);
      } finally {
        lock.release();
      }
    } catch (error) {
      if (error instanceof EmailError) throw error;
      throw toImapError(error, folder);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  async deleteEmails(folder: string, uids: number[], permanent = false): Promise<void> {
    const trashFolder = permanent ? null : await this.getSpecialUseFolder("\\Trash");
    const client = this.createClient();
    try {
      await client.connect();
      const lock = await client.getMailboxLock(folder);
      try {
        const uidRange = uids.join(",");
        if (permanent) {
          await client.messageDelete(uidRange, { uid: true });
        } else {
          await this.moveOrThrow(client, uidRange, trashFolder!);
        }
      } finally {
        lock.release();
      }
    } catch (error) {
      throw toImapError(error, folder);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  async createFolder(path: string): Promise<void> {
    const client = this.createClient();
    try {
      await client.connect();
      await client.mailboxCreate(path);
    } catch (error) {
      throw toImapError(error, path);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  /**
   * Renames a mailbox, returning the paths the server reports rather than the
   * ones requested — a server is free to normalise the delimiter or to prefix
   * the personal namespace, and the RENAME response is the authority on where
   * the folder ended up.
   */
  async renameFolder(path: string, newPath: string): Promise<{ path: string; newPath: string }> {
    // A server may refuse this while another session has the folder open
    // (RFC 2180 §3), so none of the kept connections may be that session.
    this.pool.closeIdle();
    const client = this.createClient();
    try {
      await client.connect();
      const result = await client.mailboxRename(path, newPath);
      // A rename can move the Sent/Drafts/Trash folder this service resolves
      // special-use flags to, and the cache lives for the process lifetime, so
      // every entry is dropped rather than guessing which one was affected —
      // re-resolving costs one LIST, a stale entry costs a failed append.
      this.specialUseCache.clear();
      return {
        path: result?.path ?? path,
        newPath: result?.newPath ?? newPath,
      };
    } catch (error) {
      throw toImapError(error, path);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  async deleteFolder(path: string): Promise<void> {
    // As in renameFolder: no kept connection may have the folder open.
    this.pool.closeIdle();
    const client = this.createClient();
    try {
      await client.connect();
      await client.mailboxDelete(path);
      // The deleted folder may be the Sent/Drafts/Trash mailbox this service
      // resolved a special-use flag to, and that cache lives for the process
      // lifetime. Every entry is dropped rather than guessing which one was
      // affected — re-resolving costs one LIST, a stale entry costs an append
      // to a folder that no longer exists.
      this.specialUseCache.clear();
    } catch (error) {
      throw toImapError(error, path);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  async downloadAttachment(folder: string, uid: number, partId: string): Promise<AttachmentBytes>;
  async downloadAttachment(
    folder: string,
    uid: number,
    partId: string,
    maxBytes: number,
  ): Promise<AttachmentDownload>;
  async downloadAttachment(
    folder: string,
    uid: number,
    partId: string,
    maxBytes?: number,
  ): Promise<AttachmentDownload> {
    try {
      return await this.pool.read(folder, async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          // imapflow's download meta.expectedSize is the whole message's
          // RFC822.SIZE, not this part's (#131), so it says nothing about
          // whether the attachment fits. The part's own size is in BODYSTRUCTURE,
          // which is one cheap FETCH and only worth it when there is a ceiling.
          if (maxBytes !== undefined) {
            const node = await this.findBodyPart(client, uid, partId);
            const estimate = node ? decodedSizeLowerBound(node) : undefined;
            if (node && estimate !== undefined && estimate > maxBytes) {
              // Over the ceiling before a byte of the body is read, which is
              // precisely the transfer this ceiling exists to avoid.
              return {
                filename: partFilename(node) || `attachment-${partId}`,
                contentType: node.type || "application/octet-stream",
                size: estimate,
                oversized: true,
              };
            }
          }

          // With a ceiling, imapflow's own limiter (on the decoded stream) stops
          // fetching once one byte past it has arrived. Transfer can overshoot by
          // up to one FETCH chunk, but the buffer never holds more than
          // maxBytes + 1 bytes, and a part with no usable size is still refused.
          const { meta, content } = await client.download(
            String(uid),
            partId,
            maxBytes === undefined
              ? { uid: true, chunkSize: ATTACHMENT_CHUNK_BYTES }
              : { uid: true, chunkSize: chunkSizeUnder(maxBytes), maxBytes: maxBytes + 1 },
          );
          if (!content) {
            throw new EmailError(
              `Attachment ${partId} not found for email ${uid}`,
              ErrorCode.ATTACHMENT_NOT_FOUND,
              uid,
            );
          }

          const attachment = {
            filename: meta.filename || `attachment-${partId}`,
            contentType: meta.contentType || "application/octet-stream",
          };

          const chunks: Buffer[] = [];
          for await (const chunk of content) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const buffer = Buffer.concat(chunks);
          const size = buffer.length;

          if (maxBytes !== undefined && size > maxBytes) {
            // The limiter cut the stream, so the true size is only known to be larger.
            return { ...attachment, size, oversized: true, sizeIsLowerBound: true };
          }
          return { ...attachment, size, oversized: false, content: buffer };
        } finally {
          lock.release();
        }
      });
    } catch (error) {
      if (error instanceof EmailError) throw error;
      throw toImapError(error, folder);
    }
  }

  /**
   * Names tried when no folder carries the special-use flag. `\Archive` is
   * deliberately absent: archive_email moves mail out of sight, and a folder
   * that merely happens to be called "Archive" is not proof the server or the
   * user's client treats it as the archive.
   */
  private static FALLBACK_NAMES: Record<string, string[]> = {
    "\\Sent": ["Sent", "Sent Messages", "Sent Items", "INBOX.Sent"],
    "\\Drafts": ["Drafts", "Draft", "INBOX.Drafts"],
    "\\Trash": ["Trash", "Deleted Items", "Deleted Messages", "INBOX.Trash"],
  };

  private specialUseCache = new Map<string, string>();

  async getSpecialUseFolder(flag: string): Promise<string> {
    const cached = this.specialUseCache.get(flag);
    if (cached) return cached;

    try {
      return await this.pool.read(undefined, async (client) => {
        const mailboxes = await client.list();

        // Try special-use flag first
        const byFlag = mailboxes.find((mb) => mb.specialUse === flag);
        if (byFlag) {
          this.specialUseCache.set(flag, byFlag.path);
          return byFlag.path;
        }

        // Fallback to common names
        const fallbacks = ImapService.FALLBACK_NAMES[flag] || [];
        const paths = new Set(mailboxes.map((mb) => mb.path));
        for (const name of fallbacks) {
          if (paths.has(name)) {
            this.specialUseCache.set(flag, name);
            return name;
          }
        }

        throw new EmailError(
          `FOLDER_NOT_FOUND: No folder found for ${flag}`,
          ErrorCode.FOLDER_NOT_FOUND,
        );
      });
    } catch (error) {
      if (error instanceof EmailError) throw error;
      throw toImapError(error);
    }
  }

  async appendMessage(
    folder: string,
    rawSource: Buffer,
    flags: string[],
  ): Promise<{ uid: number }> {
    const client = this.createClient();
    try {
      await client.connect();
      const result = await (client as any).append(folder, rawSource, flags);
      // ImapFlow returns { uid } when UIDPLUS is supported, false otherwise
      return { uid: result && typeof result === "object" && "uid" in result ? result.uid : 0 };
    } catch (error) {
      throw toImapError(error, folder);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  async fetchRawSource(folder: string, uid: number): Promise<Buffer> {
    try {
      return await this.pool.read(folder, async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          const fetchResult = await client.fetchOne(String(uid), { source: true }, { uid: true });
          if (!fetchResult || !fetchResult.source) {
            throw new EmailError(`Email UID ${uid} not found`, ErrorCode.EMAIL_NOT_FOUND, uid);
          }
          return Buffer.isBuffer(fetchResult.source)
            ? fetchResult.source
            : Buffer.from(fetchResult.source);
        } finally {
          lock.release();
        }
      });
    } catch (error) {
      if (error instanceof EmailError) throw error;
      throw toImapError(error, folder);
    }
  }

  /** One message's raw source and flags, for update_draft. */
  async fetchDraft(folder: string, uid: number): Promise<DraftSource> {
    try {
      return await this.pool.read(folder, async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          const fetched = await client.fetchOne(
            String(uid),
            { source: true, flags: true },
            { uid: true },
          );
          if (!fetched || !fetched.source) {
            throw new EmailError(
              `Draft UID ${uid} not found in ${folder}`,
              ErrorCode.EMAIL_NOT_FOUND,
              uid,
            );
          }
          return {
            source: Buffer.isBuffer(fetched.source) ? fetched.source : Buffer.from(fetched.source),
            flags: [...(fetched.flags ?? [])],
          };
        } finally {
          lock.release();
        }
      });
    } catch (error) {
      if (error instanceof EmailError) throw error;
      throw toImapError(error, folder);
    }
  }

  /**
   * Swaps the message at `uid` for `raw`, in the same folder.
   *
   * With RFC 8508 REPLACE the server does it atomically. Otherwise the new
   * version is appended first and the old one expunged only after that
   * succeeded, so a failure at any point leaves at least one copy: never zero.
   * A failure after the APPEND leaves two, which `previousRemoved: false`
   * reports rather than hides. So does a server without UIDPLUS when another
   * message in the folder is already flagged \Deleted: its plain EXPUNGE
   * would purge that message too, so the old version is left in place.
   *
   * The new UID comes from the server's APPENDUID (UIDPLUS); imapflow already
   * falls back to the EXISTS sequence number when appending to the selected
   * folder, and failing both, the new version is found by its Message-ID.
   * `null` means none of these identified it, which is reported rather than
   * guessed.
   */
  async replaceDraft(
    folder: string,
    uid: number,
    raw: Buffer,
    flags: string[],
    messageId: string,
  ): Promise<DraftReplacement> {
    const client = this.createClient();
    try {
      await client.connect();
      const lock = await client.getMailboxLock(folder);
      try {
        // The folder as selected, after imapflow's normalisation (namespace
        // prefix, INBOX case), so REPLACE targets the mailbox the lock opened.
        const selected = (client.mailbox || undefined)?.path || folder;
        // It goes out as an atom. A name that needs modified UTF-7 (non-ASCII,
        // or an `&`) would need imapflow's encodePath, an internal module, so
        // it takes the non-atomic path instead, which is still correct.
        if (client.capabilities.has("REPLACE") && /^[\x20-\x25\x27-\x7e]+$/.test(selected)) {
          const replacedUid = await uidReplace(
            client,
            uid,
            selected,
            raw,
            storableFlags(client, flags),
          );
          return {
            // The swap is done, so failing to learn the UID is not a failure.
            uid: replacedUid ?? (await findByMessageId(client, messageId, uid).catch(() => null)),
            previousRemoved: true,
            atomic: true,
          };
        }

        const appended = await client.append(folder, raw, flags);
        if (!appended) {
          throw new EmailError(
            `Could not save the new version of draft ${uid} to ${folder}: the server refused the APPEND. The draft is unchanged.`,
            ErrorCode.OPERATION_FAILED,
          );
        }

        // From here the new version is safe on the server. Nothing below may
        // throw: an error would read as "nothing was saved" and invite a
        // retry, adding a third copy. What goes wrong is reported instead.
        const newUid =
          appended.uid ?? (await findByMessageId(client, messageId, uid).catch(() => null));

        let previousRemoved = false;
        try {
          if (await canExpungeOnly(client, uid)) {
            await client.messageDelete(String(uid), { uid: true });
            // imapflow's delete resolves true even when the \Deleted STORE
            // before the EXPUNGE was refused, so look rather than trust it.
            const remaining = await client.search({ uid: String(uid) }, { uid: true });
            previousRemoved = Array.isArray(remaining) && !remaining.includes(uid);
          } else {
            console.error(
              `[email-mcp] Saved the new draft, but left UID ${uid} in ${folder}: without UIDPLUS the expunge would also remove other messages already marked \\Deleted there`,
            );
          }
        } catch (deleteError) {
          console.error(
            `[email-mcp] Saved the new draft, but could not remove UID ${uid}:`,
            deleteError,
          );
        }
        return { uid: newUid, previousRemoved, atomic: false };
      } finally {
        lock.release();
      }
    } catch (error) {
      if (error instanceof EmailError) throw error;
      throw toImapError(error, folder);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  async getFolderStatus(folder: string): Promise<{ total: number; unseen: number }> {
    try {
      return await this.pool.read(undefined, async (client) => {
        const status = await client.status(folder, { messages: true, unseen: true });
        // imapflow resolves `false` when STATUS is refused on a folder that does
        // exist, such as a \Noselect parent; zeros would claim it is empty.
        if (!status) {
          throw new EmailError(
            `The server refused STATUS on ${folder}; it may not hold messages (a parent-only folder).`,
            ErrorCode.OPERATION_FAILED,
          );
        }
        return { total: status.messages ?? 0, unseen: status.unseen ?? 0 };
      });
    } catch (error) {
      throw toImapError(error, folder);
    }
  }
}

/**
 * Pulls the Message-IDs out of one raw header line, by name.
 *
 * imapflow hands back the header lines as bytes, so the block has to be
 * unfolded first: RFC 5322 §2.2.3 lets a long References run across
 * continuation lines, and a chain split mid-header would otherwise lose every
 * id after the first line.
 */
function parseMessageIdHeader(headers: Buffer | undefined, name: string): string[] {
  if (!headers) return [];
  const unfolded = headers.toString("utf-8").replace(/\r?\n[ \t]+/g, " ");
  const prefix = `${name.toLowerCase()}:`;
  const line = unfolded.split(/\r?\n/).find((l) => l.toLowerCase().startsWith(prefix));
  if (!line) return [];
  return line.match(/<[^<>]+>/g) ?? [];
}

/**
 * Flattens one of mailparser's address fields, which is either a single
 * `AddressObject`, an array of them, or absent.
 */
function addressList(field: unknown): Array<{ name?: string; address: string }> {
  const objects = Array.isArray(field) ? field : field ? [field] : [];
  return objects
    .flatMap((addr: any) => addr?.value ?? [])
    .map((a: any) => ({ name: a.name, address: a.address || "" }));
}

function compareSummaries(
  a: EmailSummary,
  b: EmailSummary,
  sortBy: "date" | "from" | "subject",
  sortOrder: "asc" | "desc",
): number {
  const direction = sortOrder === "desc" ? -1 : 1;

  switch (sortBy) {
    case "from": {
      const aKey = a.from.name ?? a.from.address;
      const bKey = b.from.name ?? b.from.address;
      return direction * aKey.localeCompare(bKey, undefined, { sensitivity: "base" });
    }
    case "subject":
      return direction * a.subject.localeCompare(b.subject, undefined, { sensitivity: "base" });
    default: {
      const aTime = new Date(a.date).getTime();
      const bTime = new Date(b.date).getTime();
      const aVal = Number.isNaN(aTime) ? 0 : aTime;
      const bVal = Number.isNaN(bTime) ? 0 : bTime;
      return direction * (aVal - bVal);
    }
  }
}

/**
 * Whether a FETCH response is the server announcing another client's flag
 * change (RFC 3501 §7.4.2) rather than answering ours. imapflow hands over
 * both, but an answer to a UID FETCH always carries the UID.
 */
function isFlagUpdate(msg: { uid?: number }): boolean {
  return msg.uid === undefined;
}

function hasAttachmentParts(bodyStructure: any): boolean {
  return collectAttachmentParts(bodyStructure).length > 0;
}

/** The BODYSTRUCTURE node whose part path is `partId`, searched depth-first. */
function findPartNode(node: BodyPartNode | undefined, partId: string): BodyPartNode | undefined {
  if (!node) return undefined;
  if (node.part === partId) return node;
  for (const child of node.childNodes ?? []) {
    const found = findPartNode(child, partId);
    if (found) return found;
  }
  return undefined;
}

interface BodyStructureAttachment {
  part: string;
  filename?: string;
  contentType: string;
  size: number;
  method?: string;
  charset?: string;
}

function collectAttachmentParts(
  node: any,
  out: BodyStructureAttachment[] = [],
): BodyStructureAttachment[] {
  if (!node) return out;
  if (node.childNodes?.length) {
    for (const child of node.childNodes) collectAttachmentParts(child, out);
    return out;
  }
  const disposition = String(node.disposition ?? "").toLowerCase();
  const filename: string | undefined =
    node.dispositionParameters?.filename ?? node.parameters?.name;
  const type = String(node.type ?? "").toLowerCase();
  if (type.startsWith("multipart/")) return out;
  // Calendar invitations are often delivered inline with no filename or
  // disposition, so text/calendar collects unconditionally.
  const isCalendar = type === "text/calendar";
  // Apple Mail writes forwarded file attachments as `inline`, so disposition
  // alone cannot separate them from images the HTML body embeds. Content-ID is
  // the discriminator: an embedded image is referenced by one, a forwarded file
  // has none. imapflow exposes it as `node.id`, so this needs no extra fetch.
  const isInlineFile = disposition === "inline" && Boolean(filename) && !node.id;
  if (
    disposition === "attachment" ||
    (filename && disposition !== "inline") ||
    isInlineFile ||
    isCalendar
  ) {
    out.push({
      part: String(node.part ?? "1"),
      filename,
      contentType: node.type || "application/octet-stream",
      size: node.size ?? 0,
      method: isCalendar ? (node.parameters?.method ?? undefined) : undefined,
      charset: isCalendar ? (node.parameters?.charset ?? undefined) : undefined,
    });
  }
  return out;
}

const MAX_INLINE_CALENDAR_BYTES = 256 * 1024;

function buildCalendarParts(
  attachmentParts: BodyStructureAttachment[],
  parsedAttachments: Attachment[],
): CalendarPart[] {
  const structureParts = attachmentParts.filter(
    (att) => att.contentType.toLowerCase() === "text/calendar",
  );
  if (structureParts.length === 0) return [];
  const decodedParts = parsedAttachments.filter(
    (att) => (att.contentType ?? "").toLowerCase() === "text/calendar",
  );
  // Both the BODYSTRUCTURE walk and mailparser emit parts in document order,
  // so equal counts pair up by index. On a mismatch, return metadata only and
  // let download_attachment provide the bytes.
  const correlated = decodedParts.length === structureParts.length;
  return structureParts.map((att, index) => {
    const part: CalendarPart = {
      partId: att.part,
      contentType: att.contentType,
      method: att.method ? att.method.toUpperCase() : null,
      filename: att.filename ?? null,
      size: att.size,
    };
    if (correlated) {
      const content = decodedParts[index].content;
      if (content.length > MAX_INLINE_CALENDAR_BYTES) {
        // A mid-file cut would be syntactically broken ICS, so withhold instead.
        part.truncated = true;
      } else {
        part.content = decodeText(content, att.charset);
      }
    }
    return part;
  });
}

/**
 * mailparser leaves attachment bytes charset-undecoded, so honor the part's
 * declared charset (e.g. ISO-8859-1 from older Exchange senders).
 */
function decodeText(buffer: Buffer, charset?: string): string {
  if (charset) {
    try {
      return new TextDecoder(charset).decode(buffer);
    } catch {
      // Unknown charset label — fall through to UTF-8.
    }
  }
  return buffer.toString("utf-8");
}

/** A parsed IMAP response, as far as its response code goes. */
type ResponseWithCode = { attributes?: Array<{ section?: Array<{ value?: unknown }> }> };

/** The slice of imapflow's internal `exec` that `uidReplace` drives. */
type ExecClient = {
  exec: (
    command: string,
    attributes: unknown[],
    options: { untagged: Record<string, (untagged: ResponseWithCode) => Promise<void>> },
  ) => Promise<{ response?: ResponseWithCode; next?: () => void }>;
};

/**
 * `UID REPLACE` (RFC 8508 §3.4), returning the new UID from the APPENDUID
 * response code when the server sends one.
 *
 * imapflow has no REPLACE command, so this drives `exec` directly, as
 * `imapSort` does for SORT. Unlike SORT it does not fail soft: a refusal
 * leaves the old message untouched (the command is atomic), and the caller
 * needs to hear about it rather than fall through to a non-atomic swap that
 * would most likely be refused for the same reason.
 */
async function uidReplace(
  client: ImapFlow,
  uid: number,
  folder: string,
  raw: Buffer,
  flags: string[],
): Promise<number | undefined> {
  // RFC 8508 §3.4 sends APPENDUID in an untagged OK, ahead of the EXPUNGE,
  // and the tagged OK carries no code. imapflow drops untagged OK after
  // login, so it is caught here; the tagged reply is read too, for a server
  // that puts it there instead.
  let appendUid: number | undefined;
  const response = await (client as unknown as ExecClient).exec(
    "UID REPLACE",
    [
      { type: "SEQUENCE", value: String(uid) },
      { type: "ATOM", value: folder },
      flags.map((flag) => ({ type: "ATOM", value: flag })),
      { type: "LITERAL", value: raw },
    ],
    {
      untagged: {
        OK: async (untagged: ResponseWithCode) => {
          appendUid ??= appendUidOf(untagged);
        },
      },
    },
  );
  // imapflow's own commands call this to release the response; skipping it
  // would leave the connection waiting on a reader that never runs.
  response?.next?.();
  return appendUid ?? appendUidOf(response?.response);
}

/** The UID in an `[APPENDUID <validity> <uid>]` response code, if there is one. */
function appendUidOf(response: ResponseWithCode | undefined): number | undefined {
  const section = response?.attributes?.[0]?.section;
  const code = section?.[0]?.value;
  if (typeof code !== "string" || code.toUpperCase() !== "APPENDUID") return undefined;
  const value = section?.[2]?.value;
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : undefined;
}

/**
 * Whether expunging `uid` removes only `uid`. With UIDPLUS imapflow sends
 * `UID EXPUNGE <uid>`; without it, a plain `EXPUNGE`, which also removes
 * every other message in the folder already flagged \Deleted — mail the user
 * marked for deletion but has not purged, which update_draft must not purge
 * for them. Without UIDPLUS, then, it is safe only when no other message
 * carries the flag.
 */
async function canExpungeOnly(client: ImapFlow, uid: number): Promise<boolean> {
  if (client.capabilities.has("UIDPLUS")) return true;
  const deleted = await client.search({ deleted: true }, { uid: true });
  return Array.isArray(deleted) && deleted.every((u) => u === uid);
}

/**
 * The flags the selected folder can store. imapflow's APPEND drops the rest
 * against PERMANENTFLAGS itself; REPLACE goes through `exec`, so it is done
 * here, or a keyword the folder does not allow could get the command refused.
 */
function storableFlags(client: ImapFlow, flags: string[]): string[] {
  const permanent = client.mailbox ? client.mailbox.permanentFlags : undefined;
  if (!permanent || permanent.size === 0 || permanent.has("\\*")) return flags;
  const allowed = new Set([...permanent].map((flag) => flag.toLowerCase()));
  return flags.filter((flag) => allowed.has(flag.toLowerCase()));
}

/**
 * The UID of the message carrying `messageId` in the selected folder, or null.
 * `exclude` is the version being replaced; the highest remaining UID wins,
 * since a newer APPEND always takes a higher one.
 */
async function findByMessageId(
  client: ImapFlow,
  messageId: string,
  exclude: number,
): Promise<number | null> {
  const found = await client.search({ header: { "message-id": messageId } }, { uid: true });
  const candidates = (Array.isArray(found) ? found : []).filter((u) => u !== exclude);
  return candidates.length > 0 ? Math.max(...candidates) : null;
}
