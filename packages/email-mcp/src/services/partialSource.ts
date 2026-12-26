import type { ImapFlow } from "imapflow";
import type { ParsedMail } from "mailparser";
import type { BodyPartNode } from "./ImapService.js";
import { parseSource } from "./parseSource.js";

const BLANK_LINE = "\r\n\r\n";
/** Text this long after an attachment is not a signature or a list footer. */
const MAX_LATER_TEXT_BYTES = 64 * 1024;
/** Keeps the FETCH command line short. */
const MAX_LATER_PARTS = 50;
/** What may follow the last boundary: its line break, and one blank line. */
const MAX_TRAILING_BYTES = 4;
/** The longest Content-ID mailparser matches in full when it embeds images. */
const MAX_CONTENT_ID = 255;
/** An image mailparser embedded in the HTML although its bytes were left out. */
const EMPTY_IMAGE = /data:image\/\w+;base64,(?![\w+/=])/;

/**
 * Parses a large message without downloading its attachments, or returns
 * undefined, in which case the caller reads it whole.
 *
 * Only the plainest layout qualifies: a multipart/mixed whose first part, the
 * readable body, ends inside `head` (the message's first bytes, already read),
 * followed by base64 attachments and perhaps a short text. mailparser is given
 * the message's own bytes, less the content of the attachment that runs past
 * the end of `head` and of those after it. Attachment content reaches the
 * result only as an image embedded in the HTML, so leaving it out is safe as
 * long as mailparser splits the message where the server does. To be sure of
 * that, the sizes must add up to the whole message, and mailparser must find
 * as many attachments as the server lists.
 */
export async function parseWithoutAttachments(
  client: ImapFlow,
  uid: number,
  head: Buffer,
  size: number,
  root: BodyPartNode | undefined,
): Promise<ParsedMail | undefined> {
  const boundary = root?.parameters?.boundary;
  const [body, ...later] = root?.childNodes ?? [];
  if (root?.type !== "multipart/mixed" || !boundary || !body || !isPlainBody(body)) return;
  if (later.length > MAX_LATER_PARTS) return;
  if (!later.every((node) => isShortText(node) || isSkippable(node))) return;

  const delimiter = Buffer.from(`\r\n--${boundary}\r\n`);
  const closing = Buffer.from(`\r\n--${boundary}--`);
  // The first delimiter opens the body, the second one closes it.
  const opening = head.indexOf(delimiter);
  let at = opening < 0 ? -1 : head.indexOf(delimiter, opening + delimiter.length);
  if (at < 0) return;

  // Walk to the part that runs past the end of `head`. Everything before its
  // content is kept as it is, small attachments included.
  let cut = 0;
  let cutAt = 0;
  for (; ; cut++) {
    const node = later[cut];
    if (!node || !head.subarray(at, at + delimiter.length).equals(delimiter)) return;
    const headerStart = at + delimiter.length;
    const blank = head.indexOf(BLANK_LINE, headerStart);
    if (blank < 0) return;
    cutAt = blank + BLANK_LINE.length;
    at = cutAt + (node.size ?? 0);
    if (at + delimiter.length <= head.length) continue;
    if (!isSkippable(node) || !hasType(head.subarray(headerStart, cutAt), node)) return;
    break;
  }

  const pieces = [head.subarray(0, cutAt)];
  let skipped = later[cut].size ?? 0;
  let end: Buffer = closing;
  const rest = later.slice(cut + 1);
  if (rest.length > 0) {
    const tailBytes = closing.length + MAX_TRAILING_BYTES;
    const reply = await fetchRest(client, uid, rest, size - tailBytes, tailBytes);
    if (!reply) return;
    for (const node of rest) {
      const header = reply.bodyParts?.get(`${node.part}.mime`);
      if (!header) return;
      pieces.push(delimiter, header);
      if (isSkippable(node)) {
        if (!hasType(header, node)) return;
        skipped += node.size ?? 0;
      } else {
        const content = reply.bodyParts?.get(`${node.part}`);
        if (!content) return;
        pieces.push(content);
      }
    }
    // With the real end of the message in place, the sizes add up only if every
    // boundary line in between is exactly the expected one.
    const endAt = reply.source?.lastIndexOf(closing) ?? -1;
    if (!reply.source || endAt < 0) return;
    end = reply.source.subarray(endAt);
    if (!/^(\r\n)*$/.test(end.toString("latin1", closing.length))) return;
  }
  pieces.push(end);
  const source = Buffer.concat(pieces);
  const missing = size - source.length - skipped;
  // When an attachment comes last the end was not read, and cannot matter.
  if (missing < 0 || missing > (rest.length > 0 ? 0 : MAX_TRAILING_BYTES)) return;

  const parsed = await parseSource(source, root).catch(() => undefined);
  if (parsed?.attachments.length !== countAttachments(root)) return;
  if (EMPTY_IMAGE.test(parsed.html || "")) return;
  return parsed;
}

function isText(node: BodyPartNode): boolean {
  return node.type === "text/plain" || node.type === "text/html";
}

/** Text and HTML, alone or as alternatives, with any images the HTML embeds. */
function isPlainBody(node: BodyPartNode): boolean {
  if (node.type === "multipart/alternative" || node.type === "multipart/related") {
    return node.childNodes?.every(isPlainBody) ?? false;
  }
  return isText(node) || (node.type?.startsWith("image/") ?? false);
}

function isShortText(node: BodyPartNode): boolean {
  return isText(node) && node.size !== undefined && node.size <= MAX_LATER_TEXT_BYTES;
}

/** Base64 lines cannot be boundaries, so nothing in such a part can end it early. */
function isSkippable(node: BodyPartNode): boolean {
  return (
    /^(application|image|audio|video)\//.test(node.type ?? "") &&
    node.encoding === "base64" &&
    node.size !== undefined &&
    !node.parameters?.boundary &&
    (node.id?.length ?? 0) <= MAX_CONTENT_ID
  );
}

/** Whether a part's own header plainly states the type the server reported. */
function hasType(header: Buffer, node: BodyPartNode): boolean {
  const types = [...header.toString("latin1").matchAll(/^content-type:\s*([^\s;]+)/gim)];
  return types.length === 1 && types[0][1].toLowerCase() === node.type;
}

/** How many leaves mailparser files as attachments, if it reads them as the server does. */
function countAttachments(node: BodyPartNode): number {
  if (node.childNodes) return node.childNodes.reduce((n, child) => n + countAttachments(child), 0);
  return isText(node) && (!node.disposition || node.disposition === "inline") ? 0 : 1;
}

/** The headers of `parts`, the content of the texts among them, and the message's last bytes. */
async function fetchRest(
  client: ImapFlow,
  uid: number,
  parts: BodyPartNode[],
  start: number,
  maxLength: number,
) {
  const bodyParts = parts.flatMap(({ part }, i) =>
    isSkippable(parts[i]) ? [`${part}.mime`] : [`${part}.mime`, `${part}`],
  );
  try {
    const query = { source: { start, maxLength }, bodyParts };
    return (await client.fetchOne(String(uid), query, { uid: true })) || undefined;
  } catch (error) {
    // The server answered, and refused to give out parts. The whole may still do.
    const status = (error as { responseStatus?: string } | undefined)?.responseStatus;
    if (status === "NO" || status === "BAD") return undefined;
    throw error;
  }
}
