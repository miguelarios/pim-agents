import type { Contact } from "@miguelarios/pim-core";

/** Normalises a URL or href to a comparable path: origin stripped, trailing slashes trimmed. */
export function collectionPath(ref: string): string {
  try {
    return new URL(ref, "http://placeholder.invalid").pathname.replace(/\/+$/, "");
  } catch {
    return ref.replace(/\/+$/, "");
  }
}

/** One card as read from the server: the parsed summary, where it is, and its etag. */
export interface ReadCard {
  url: string;
  etag?: string;
  contact: Contact;
}

/** The reads the cache needs. Paths are what `collectionPath` returns. */
export interface BookReader {
  /** The book's change marker as of now, or undefined when the server has none to trust. */
  version(url: string): Promise<string | undefined>;
  /** Every card's path and etag, without bodies. Undefined when the server will not say. */
  etags(url: string): Promise<Map<string, string | undefined> | undefined>;
  /** The paths in the order `cards` returns them. Undefined when the server will not say. */
  order(url: string, paths: string[]): Promise<string[] | undefined>;
  /** The named cards. Undefined when any of them could not be read. */
  cards(url: string, paths: string[]): Promise<ReadCard[] | undefined>;
  /** Every card in the book, exactly as an uncached read returns them. */
  book(url: string): Promise<ReadCard[]>;
}

interface CachedCard {
  etag: string;
  /**
   * The contact as JSON. A parsed contact's strings are slices that keep the
   * whole server response they were cut from in memory, photos included; the
   * JSON text is a copy that keeps nothing. It also hands every call its own
   * objects, so no caller can alter what the next one is given.
   */
  json: string;
}

interface CachedBook {
  version: string;
  /** When the etags were last compared, in ms. 0 forces a comparison on the next read. */
  checkedAt: number;
  /** By path, in the server's order. */
  cards: Map<string, CachedCard>;
  bytes: number;
}

/**
 * Books Nextcloud generates. Their markers do not cover their content: which
 * accounts `z-server-generated--system` shows depends on group membership and
 * sharing settings, which change without a new sync-token, and
 * `z-app-generated--contactsinteraction--recent` only has a timestamp in whole
 * seconds.
 */
const GENERATED_BOOK = /\/z-(server|app)-generated--[^/]*$/;

/**
 * All cached books together, counting two bytes per character: about 25,000
 * contacts. The published container runs under a 256 MB limit.
 */
const MAX_BYTES = 32 * 1024 * 1024;

/** How long an unchanged marker is believed before the etags are compared anyway. */
const RECHECK_MS = 10 * 60 * 1000;

/**
 * How long after a refresh began calls still wait for it. One stuck on a dead
 * connection takes a minute or more to fail, while a new request would work.
 */
const JOIN_WITHIN_MS = 5_000;

/** Characters a card costs besides its JSON: path, etag, map entry. */
const CARD_OVERHEAD = 200;

/**
 * Summary contacts of whole address books, kept between calls.
 *
 * Nothing is answered from here without a marker (sync-token plus ctag) the
 * server gave during the same call. Same marker: the book is unchanged and the
 * kept contacts are the answer. Different marker: the etags are listed, only
 * the changed cards are read, and the server is asked for the order again.
 *
 * The etag listing is used rather than `sync-collection`: it has no tokens to
 * expire and no partial answers to continue, and it is the same request an
 * uncached read starts with, so both see the same set of cards.
 *
 * `contacts` returns undefined whenever it cannot answer; the caller then reads
 * the book as if there were no cache. Cached data is for reads only. A write
 * needs the raw card and its etag, and neither is served from here.
 */
export class BookCache {
  /** Least recently used first. */
  private books = new Map<string, CachedBook>();
  private refreshing = new Map<string, { ended: Promise<void>; since: number }>();
  /** Books whose content changed under an unchanged marker. */
  private untrusted = new Set<string>();

  constructor(
    private reader: BookReader,
    private maxBytes = MAX_BYTES,
  ) {}

  /**
   * The book's contacts as of this call. `version` is the marker the caller
   * read earlier in the same call. Before the cards, never after: a change
   * landing in between then leaves an old marker on newer cards, which only
   * costs another refresh.
   */
  async contacts(url: string, version: string): Promise<Contact[] | undefined> {
    const key = collectionPath(url);
    if (GENERATED_BOOK.test(key) || this.untrusted.has(key)) return undefined;
    const pending = this.refreshing.get(key);
    const waitMs = pending ? pending.since + JOIN_WITHIN_MS - Date.now() : 0;
    const running = pending && waitMs > 0 ? pending : undefined;
    if (running) await settledWithin(running.ended, waitMs);
    const held = this.held(url, version);
    if (held) return held;
    const have = this.books.get(key);
    // One wait is enough. If the refresh waited for left nothing (it failed, or
    // the book is over the limit) or another has begun, queueing further calls
    // would run them one after another where they used to run at once.
    if (running && (!have || this.refreshing.has(key))) return undefined;

    const refresh = this.refresh(key, url, version, have);
    const done = () => {
      // A stuck refresh may have been replaced by a newer one.
      if (this.refreshing.get(key) === entry) this.refreshing.delete(key);
    };
    const entry = { ended: refresh.then(done, done), since: Date.now() };
    this.refreshing.set(key, entry);
    return refresh;
  }

  /** The book's contacts if they can be given without asking the server anything. */
  held(url: string, version: string): Contact[] | undefined {
    const key = collectionPath(url);
    const have = this.books.get(key);
    if (have?.version !== version || Date.now() - have.checkedAt >= RECHECK_MS) return undefined;
    this.books.delete(key);
    this.books.set(key, have);
    return [...have.cards.values()].map((card) => JSON.parse(card.json));
  }

  /** After a write to the book: compare etags on the next read, whatever the marker says. */
  recheck(url: string): void {
    const have = this.books.get(collectionPath(url));
    if (have) have.checkedAt = 0;
  }

  forget(url: string): void {
    this.books.delete(collectionPath(url));
  }

  /** Drops books the account no longer lists: deleted, or no longer shared. */
  keepOnly(urls: string[]): void {
    const listed = new Set(urls.map(collectionPath));
    for (const key of this.books.keys()) if (!listed.has(key)) this.books.delete(key);
  }

  private async refresh(
    key: string,
    url: string,
    version: string,
    have: CachedBook | undefined,
  ): Promise<Contact[]> {
    const checkedAt = Date.now();
    const cards = have && (await this.changedCards(url, have));
    if (have && cards) {
      // A changed book under the marker it had before means the marker is not
      // one, unless the change landed after the marker was read: ask again.
      if (
        cards !== have.cards &&
        have.version === version &&
        (await this.reader.version(url)) === version
      ) {
        this.untrusted.add(key);
      }
      this.store(key, version, checkedAt, cards);
      return [...cards.values()].map((card) => JSON.parse(card.json));
    }

    const read = await this.reader.book(url);
    this.store(key, version, checkedAt, toCached(read));
    return read.map((card) => card.contact);
  }

  /**
   * The book's cards now, reusing those whose etag still matches: the very map
   * in hand when nothing changed, undefined when a full read is due.
   */
  private async changedCards(
    url: string,
    have: CachedBook,
  ): Promise<Map<string, CachedCard> | undefined> {
    const etags = await this.reader.etags(url);
    if (!etags) return undefined;
    const changed = [...etags].flatMap(([path, etag]) =>
      etag !== undefined && have.cards.get(path)?.etag === etag ? [] : [path],
    );
    if (changed.length === 0 && etags.size === have.cards.size) return have.cards;
    // With most of the book to read, a full read is the cheaper way.
    if (changed.length > etags.size / 2) return undefined;

    const [order, read] = await Promise.all([
      etags.size > 0 ? this.reader.order(url, [...etags.keys()]) : [],
      changed.length > 0 ? this.reader.cards(url, changed) : [],
    ]);
    const fresh = read && toCached(read);
    if (!order || !fresh) return undefined;
    const stale = new Set(changed);
    const cards = new Map<string, CachedCard>();
    for (const path of order) {
      const card = stale.has(path) ? fresh.get(path) : have.cards.get(path);
      if (!card) return undefined;
      cards.set(path, card);
    }
    return cards.size === etags.size ? cards : undefined;
  }

  /** Keeps a completely read book. A partial one never gets here. */
  private store(
    key: string,
    version: string,
    checkedAt: number,
    cards: Map<string, CachedCard> | undefined,
  ): void {
    this.books.delete(key);
    if (!cards || this.untrusted.has(key)) return;
    let bytes = 0;
    for (const card of cards.values()) bytes += (card.json.length + CARD_OVERHEAD) * 2;
    if (bytes > this.maxBytes) return;
    this.books.set(key, { version, checkedAt, cards, bytes });
    let total = 0;
    for (const book of this.books.values()) total += book.bytes;
    for (const [oldest, book] of this.books) {
      if (total <= this.maxBytes) break;
      this.books.delete(oldest);
      total -= book.bytes;
    }
  }
}

/** Waits for `ended`, but no longer than `ms`. */
async function settledWithin(ended: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    ended,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

/** Undefined when a card has no etag to compare later, or two share a path. */
function toCached(read: ReadCard[]): Map<string, CachedCard> | undefined {
  const cards = new Map<string, CachedCard>();
  for (const { url, etag, contact } of read) {
    if (etag === undefined) return undefined;
    // The copy detaches the etag from the response text, as `json` does.
    cards.set(collectionPath(url), {
      etag: Buffer.from(etag).toString(),
      json: JSON.stringify(contact),
    });
  }
  return cards.size === read.length ? cards : undefined;
}
