import type { ImapFlow } from "imapflow";
import type { BodyPartNode } from "./ImapService.js";

/** Bytes to read with one more FETCH: a leaf's body from `start` on, or a part's MIME header. */
interface Wanted {
  key: string;
  node: BodyPartNode;
  /** Absent for a MIME header, whose length BODYSTRUCTURE does not give. */
  body?: { start: number; length: number };
}

interface SourcePlan {
  pieces: Array<Buffer | Wanted>;
  /** Attachment bytes the pieces leave out. */
  omitted: number;
  /** Multiparts whose closing boundary is past the end of `head`, so unseen. */
  unseenClosings: number;
}

/** The message is not laid out in a way this module can vouch for. */
class UnclearStructure extends Error {}

function check(condition: unknown): asserts condition {
  if (!condition) throw new UnclearStructure();
}

const CRLF_DASHES = "\r\n--";
const BLANK_LINE = "\r\n\r\n";
/** "Everything after `start`": IMAP has no open-ended partial fetch. */
export const REST_OF_SECTION = 0x7fffffff;

/**
 * A large message as mailparser should see it, without the attachment bytes
 * that never reach the parsed result: `head` (its first bytes, already read),
 * then every remaining part, with an empty body for each attachment past the
 * end of `head`.
 *
 * mailparser and the IMAP server each parse MIME by their own rules, so a
 * message is only cut where the two provably agree. The parts lying in `head`
 * are checked against BODYSTRUCTURE byte by byte, every part keeps its own MIME
 * header, and the total has to add up to the message's size. Undefined when
 * anything does not fit, or when there is nothing to leave out: the caller then
 * reads the message whole.
 */
export async function fetchWithoutAttachments(
  client: ImapFlow,
  uid: number,
  head: Buffer,
  message: { size?: number; bodyStructure?: unknown },
  keepInlineImages: boolean,
): Promise<Buffer | undefined> {
  try {
    check(message.size && message.bodyStructure);
    const { pieces, omitted, unseenClosings } = planSource(
      head,
      message.bodyStructure as BodyPartNode,
      keepInlineImages,
    );
    if (omitted === 0) return undefined;

    const wanted = pieces.filter((piece): piece is Wanted => !Buffer.isBuffer(piece));
    const fetched =
      wanted.length > 0 &&
      (await client.fetchOne(
        String(uid),
        {
          bodyParts: wanted.map(({ key, body }) =>
            body?.start ? { key, start: body.start, maxLength: REST_OF_SECTION } : key,
          ),
        },
        { uid: true },
      ));

    const source = Buffer.concat(
      pieces.map((piece) => {
        if (Buffer.isBuffer(piece)) return piece;
        const bytes = fetched ? fetched.bodyParts?.get(piece.key) : undefined;
        check(bytes);
        if (piece.body) check(bytes.length === piece.body.length);
        else checkHeader(bytes, piece.node, keepInlineImages);
        return bytes;
      }),
    );
    // A nested multipart that is never closed changes what mailparser makes of
    // all that follows, and BODYSTRUCTURE does not show it. The byte count does.
    // A blank line after each closing boundary is common; more is unexplained,
    // except after the outermost one, where nothing that matters can follow.
    const unaccounted = message.size - source.length - omitted;
    check(unaccounted >= 0);
    check(unseenClosings <= 1 || unaccounted <= 2 * (unseenClosings + 1));
    return source;
  } catch (error) {
    if (error instanceof UnclearStructure) return undefined;
    // The server answered, and refused to give out parts. The whole may still do.
    const status = (error as { responseStatus?: string } | undefined)?.responseStatus;
    if (status === "NO" || status === "BAD") return undefined;
    throw error;
  }
}

function planSource(head: Buffer, root: BodyPartNode, keepInlineImages: boolean): SourcePlan {
  const pieces: Array<Buffer | Wanted> = [];
  const boundaries: string[] = [];
  let omitted = 0;
  let unseenClosings = 0;
  /** How far the walk has got in `head`; undefined once it has run off the end. */
  let at: number | undefined;

  const leaveHead = (end: number) => {
    pieces.push(head.subarray(0, end));
    at = undefined;
  };

  const visitLeaf = (node: BodyPartNode) => {
    check(typeof node.size === "number");
    if (at !== undefined && at + node.size <= head.length) {
      at += node.size;
      return;
    }
    const skip = isUnreadAttachment(node, keepInlineImages);
    let start = 0;
    if (at !== undefined) {
      if (!skip) start = head.length - at;
      leaveHead(skip ? at : head.length);
    }
    if (skip) {
      omitted += node.size;
    } else if (node.size > start) {
      check(node.part);
      pieces.push({ key: node.part, node, body: { start, length: node.size - start } });
    }
  };

  const visitChildren = (node: BodyPartNode) => {
    const boundary = node.parameters?.boundary;
    check(boundary && node.childNodes?.length);
    // Which of two boundaries a line matches is open to interpretation when one
    // is the start of the other.
    check(!boundaries.some((b) => b.startsWith(boundary) || boundary.startsWith(b)));
    boundaries.push(boundary);
    const opening = Buffer.from(`${CRLF_DASHES}${boundary}\r\n`);
    const closing = Buffer.from(`${CRLF_DASHES}${boundary}--`);

    // The CRLF that ends the header is also the one the first boundary starts with.
    let nextOpening = at === undefined ? opening.subarray(2) : opening;
    if (at !== undefined) at -= 2;
    // Text no reader shows may come before the first part, and after a nested
    // multipart. Everywhere else a boundary follows the previous part directly.
    let gapAllowed = true;
    for (const child of node.childNodes) {
      check(child.part);
      if (at !== undefined) {
        const start = gapAllowed ? head.indexOf(CRLF_DASHES, at) : at;
        const headerStart = start + opening.length;
        const headerEnd = start < 0 ? -1 : head.indexOf(BLANK_LINE, headerStart - 2);
        if (headerEnd < 0) {
          leaveHead(at);
        } else {
          check(head.subarray(start, headerStart).equals(opening));
          at = headerEnd + BLANK_LINE.length;
          checkHeader(head.subarray(headerStart, at), child, keepInlineImages);
        }
      }
      if (at === undefined) pieces.push(nextOpening, { key: `${child.part}.mime`, node: child });
      nextOpening = opening;
      visit(child);
      gapAllowed = isMultipart(child);
    }

    if (at !== undefined) {
      const start = gapAllowed ? head.indexOf(CRLF_DASHES, at) : at;
      const end = start + closing.length;
      if (start < 0 || end + 2 > head.length) {
        leaveHead(at);
      } else {
        check(head.subarray(start, end).equals(closing));
        check(head.toString("latin1", end, end + 2) === "\r\n");
        at = end;
      }
    }
    if (at === undefined) {
      pieces.push(closing);
      unseenClosings++;
    }
  };

  const visit = (node: BodyPartNode) => (isMultipart(node) ? visitChildren(node) : visitLeaf(node));

  const headerEnd = head.indexOf(BLANK_LINE);
  check(headerEnd >= 0);
  at = headerEnd + BLANK_LINE.length;
  checkHeader(head.subarray(0, at), root, keepInlineImages);
  visit(root);
  return { pieces, omitted, unseenClosings };
}

function isMultipart(node: BodyPartNode): boolean {
  return node.type?.startsWith("multipart/") ?? false;
}

/**
 * Whether a leaf's bytes go unread: mailparser files it under attachments, and
 * it is neither a calendar (returned decoded) nor, where those are kept, an
 * image the HTML body can embed by Content-ID.
 */
function isUnreadAttachment(node: BodyPartNode, keepInlineImages: boolean): boolean {
  const type = node.type ?? "";
  if (type === "text/calendar") return false;
  if (type === "text/plain" || type === "text/html" || type.startsWith("message/")) {
    return node.disposition === "attachment";
  }
  // mailparser types an octet-stream by its filename, so it can be an image too.
  const embeddable = type.startsWith("image/") || type === "application/octet-stream";
  return !(keepInlineImages && embeddable && node.id);
}

/**
 * Checks that a part's own header says what BODYSTRUCTURE says about it, where
 * that decides how mailparser treats the part. Duplicated or malformed fields
 * are what the two can read differently.
 */
function checkHeader(header: Buffer, node: BodyPartNode, keepInlineImages: boolean): void {
  const text = header.toString("latin1");
  check(text === "\r\n" || text.endsWith(BLANK_LINE));
  check(!text.includes(CRLF_DASHES));
  const lines = text.replace(/\r\n[ \t]+/g, " ").split("\r\n");
  const field = (name: string): string | undefined => {
    const found = lines.filter((line) => line.toLowerCase().startsWith(name));
    check(found.length <= 1);
    return found[0]?.slice(name.length).trim();
  };
  const token = (value: string | undefined) => value?.match(/^[^\s;]+/)?.[0].toLowerCase();

  const contentType = field("content-type:");
  const disposition = field("content-disposition:");
  check(token(disposition) === (node.disposition || undefined));
  // Without a Content-Type mailparser guesses one from the filename.
  if (contentType === undefined) check(node.type === "text/plain" && disposition === undefined);
  else check(token(contentType) === node.type);

  if (isMultipart(node)) check(contentType?.includes(node.parameters?.boundary ?? "\r\n"));
  else check(!contentType?.toLowerCase().includes("boundary"));
  // mailparser reads on into a message shown inline, and a multipart left open
  // in there hides the boundaries that follow it.
  check(node.type !== "message/rfc822" || node.disposition !== "inline");
  if (keepInlineImages) check((field("content-id:") !== undefined) === Boolean(node.id));
}
