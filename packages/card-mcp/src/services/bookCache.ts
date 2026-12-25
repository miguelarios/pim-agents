import { createHash } from "node:crypto";
import type { Contact } from "@miguelarios/pim-core";

/** Where a card is and which version of it: all that is compared. */
export interface CardVersion {
  path: string;
  etag: unknown;
}

/** All kept books together, in bytes: small beside the container's 256 MB limit. */
const MAX_BYTES = 8 * 1024 * 1024;

/**
 * Books Nextcloud generates itself. They are always reread: it is Nextcloud,
 * not an edit to a card, that decides what they contain.
 */
const GENERATED_BOOK = /\/z-(server|app)-generated--[^/]*$/;

/**
 * Identifies the exact set of cards and their versions. Undefined when a card
 * has no strong etag (always quoted, RFC 9110), as only that promises that the
 * same etag means the same bytes.
 */
function fingerprint(cards: CardVersion[]): string | undefined {
  const lines: string[] = [];
  for (const { path, etag } of cards) {
    if (typeof etag !== "string" || !etag.startsWith('"')) return undefined;
    lines.push(JSON.stringify([path, etag]));
  }
  return createHash("sha256").update(lines.sort().join("\n")).digest("hex");
}

/**
 * The summary contacts of whole address books, kept between calls.
 *
 * A kept book is only ever given out for a list of cards the server sent during
 * the same call, and only if every card and every etag in it is the same as when
 * the book was read. So there is nothing to expire or to invalidate after a
 * write, and any doubt (a missing etag, a failed listing) is a mismatch, which
 * means reading the book again.
 */
export class BookCache {
  /** Oldest first. Contacts are kept as JSON, so no caller shares objects with the next one. */
  private books = new Map<string, { fingerprint: string; json: Buffer }>();

  constructor(private maxBytes = MAX_BYTES) {}

  /** Whether listing the book's cards can pay off. */
  has(book: string): boolean {
    return this.books.has(book);
  }

  /** The book's contacts, if `cards` is exactly what they were read from. */
  get(book: string, cards: CardVersion[]): Contact[] | undefined {
    const kept = this.books.get(book);
    if (!kept || kept.fingerprint !== fingerprint(cards)) return undefined;
    return JSON.parse(kept.json.toString());
  }

  /** Keeps a completely read book. `cards` are the etags that came with the contacts. */
  keep(book: string, cards: CardVersion[], contacts: Contact[]): void {
    this.books.delete(book);
    const print = fingerprint(cards);
    // A failed listing has no cards either, so an empty book is not kept.
    if (!print || cards.length === 0 || GENERATED_BOOK.test(book)) return;
    const json = Buffer.from(JSON.stringify(contacts));
    if (json.length > this.maxBytes) return;
    this.books.set(book, { fingerprint: print, json });
    let total = 0;
    for (const { json } of this.books.values()) total += json.length;
    for (const [oldest, { json }] of this.books) {
      if (total <= this.maxBytes) break;
      this.books.delete(oldest);
      total -= json.length;
    }
  }
}
