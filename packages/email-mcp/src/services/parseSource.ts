import { type ParsedMail, simpleParser } from "mailparser";
import type { BodyPartNode } from "./ImapService.js";

/**
 * Parses a message without building mailparser's `textAsHtml`, which nothing
 * here reads. Its link detection rescans the rest of the text for every email
 * address, so the time grows with the square of a long plain-text thread.
 *
 * The same option also blanks a plain-text part shown beside an HTML one
 * (a mailing-list footer in multipart/mixed), so a message with that structure
 * is parsed in full. In case the server describes a message differently from
 * how mailparser reads it, a blanked part is also recognised in the result:
 * mailparser joins body parts with `<br/>\n`, so it leaves that separator at an
 * edge or doubled.
 */
export async function parseSource(source: Buffer, structure: unknown): Promise<ParsedMail> {
  if (showsTextBesideHtml(structure as BodyPartNode | undefined)) return simpleParser(source);
  const parsed = await simpleParser(source, { skipTextToHtml: true });
  const joined = "<br/>\n";
  const html = parsed.html || "";
  const blanked =
    html.startsWith(joined) || html.endsWith(joined) || html.includes(joined + joined);
  return blanked ? simpleParser(source) : parsed;
}

function showsTextBesideHtml(root: BodyPartNode | undefined): boolean {
  let html = false;
  let text = false;
  const visit = (node: BodyPartNode, alternative: boolean) => {
    const type = node.type?.toLowerCase();
    if (!node.disposition || node.disposition === "inline") {
      if (type === "text/html") html = true;
      if (type === "text/plain" || type === "message/delivery-status") text ||= !alternative;
    }
    for (const child of node.childNodes ?? []) {
      visit(child, alternative || type === "multipart/alternative");
    }
  };
  if (root) visit(root, false);
  return html && text;
}
