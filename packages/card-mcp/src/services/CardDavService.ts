import { randomBytes, randomUUID } from "node:crypto";
import {
  CONTACT_PROPERTIES,
  type CardDavConfig,
  ConnectionError,
  type Contact,
  ContactError,
  ErrorCode,
  type TypedValue,
  ValidationError,
  buildVCard,
  checkDavCollectionResponse,
  davFetch,
  isGroup,
  parseVCard,
  toPimError,
} from "@miguelarios/pim-core";
import { DAVClient } from "tsdav";
import type { ContactsBackend } from "../providers/ContactsBackend.js";
import type {
  AddressBook,
  BookEntry,
  BookToSearch,
  ContactTransferFailure,
  ContactTransferOutcome,
  ContactTransferred,
  ContactUpdates,
  DetailLevel,
  LocatedContact,
  ResolveContactResult,
} from "../providers/types.js";
import { BookCache, type CardVersion } from "./bookCache.js";
import { pickPreferred } from "./preferred.js";

export type {
  AddressBook,
  DetailLevel,
  ContactTransferred,
  ContactTransferFailure,
  ContactTransferOutcome,
  LocatedContact,
  BookEntry,
  BookToSearch,
  ResolveContactResult,
  ContactUpdates,
} from "../providers/types.js";

/** Whether an address-book reference is a URL rather than a display name. */
function isUrlRef(ref: string): boolean {
  return /^(https?:\/\/|\/)/.test(ref);
}

/** Derives a URL slug from a display name; falls back to a random one when nothing survives. */
function slugify(displayName: string): string {
  const slug = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `addressbook-${randomBytes(4).toString("hex")}`;
}

/** Normalises a URL or href to a comparable path: origin stripped, trailing slashes trimmed. */
function collectionPath(ref: string): string {
  try {
    return new URL(ref, "http://placeholder.invalid").pathname.replace(/\/+$/, "");
  } catch {
    return ref.replace(/\/+$/, "");
  }
}

/**
 * Wiring for the shared DAV collection response checker, so every collection
 * verb in this service keeps speaking ContactError.
 */
const BOOK_DAV_CHECK = {
  resource: "address book",
  notFound: (url: string) =>
    new ContactError(`Address book not found: ${url}`, ErrorCode.ADDRESSBOOK_NOT_FOUND),
  failed: (message: string) => new ContactError(message, ErrorCode.OPERATION_FAILED),
};

/**
 * The one error every path reports a UID duplicated across books with, so
 * reads and writes name the books the same way — by whatever label the
 * caller can pass back as `addressBook`.
 */
export function duplicateContactError(uid: string, labels: string[]): ContactError {
  return new ContactError(
    `Contact ${uid} exists in more than one address book — pass addressBook to pick one of: ${labels.join(", ")}`,
    ErrorCode.CONTACT_CONFLICT,
    uid,
  );
}

/** Shared by the service guard and the tool's fast-fail, so the two cannot drift. */
export const FULL_NAME_REQUIRED = "fullName cannot be cleared: FN is required on every vCard";

/**
 * The most cards {@link CardDavService.fetchNamed} asks for. When it finds one
 * missing, its answer is thrown away and the whole book read after all, so this
 * bounds what a failed attempt can cost.
 */
const MAX_NAMED = 100;

/** One vCard read from a transfer's source book. */
interface TransferSource {
  url: string;
  etag?: string;
  data?: string;
  isGroup: boolean;
}

/**
 * A group's MEMBER lines name contacts by UID, and a server only resolves
 * them within the group's own book. Moving or copying the group card leaves
 * every member pointing at the source book — a dangling reference on every
 * server that implements groups — so the transfer refuses it per contact and
 * lets the rest of the batch proceed.
 */
function groupTransferRefusal(uid: string): string {
  return `Contact ${uid} is a group; groups cannot be moved or copied because their members must stay in the same address book`;
}

function applyDetailLevel(contact: Contact, level: DetailLevel): Contact {
  const { photo: _photo, ...rest } = contact;
  if (level === "full") return rest;
  return { ...rest, otherProperties: [] };
}

/** Fields that are arrays on `Contact`, so clearing them means `[]` rather than `undefined`. */
const REQUIRED_ARRAY_FIELDS = ["emails", "phones", "addresses", "urls"] as const;

function mergeContactUpdates(current: Contact, updates: ContactUpdates): Contact {
  const merged: Contact = { ...current };
  for (const key of Object.keys(updates) as Array<keyof ContactUpdates>) {
    const value = updates[key];
    if (value === undefined) continue;
    if (value === null) {
      if ((REQUIRED_ARRAY_FIELDS as ReadonlyArray<string>).includes(key)) {
        (merged as unknown as Record<string, unknown>)[key] = [];
      } else {
        delete (merged as unknown as Record<string, unknown>)[key];
      }
      continue;
    }
    (merged as unknown as Record<string, unknown>)[key] = value;
  }
  // `photo` and `otherProperties` are never writable here; they ride along untouched.
  merged.uid = current.uid;
  merged.photo = current.photo;
  merged.otherProperties = current.otherProperties;
  return merged;
}

/** A vCard as the server holds it: where it is, its etag, and the raw card. */
interface RawVCard {
  url: string;
  etag?: string;
  data: string;
}

/**
 * The body of a CardDAV `addressbook-query` `<filter>`, in xml-js compact
 * form. tsdav prefixes unprefixed element names with `card:`, so the keys
 * here are the bare RFC 6352 names.
 */
type AddressBookFilter = Record<string, unknown>;

/**
 * The vCard properties a text search covers, on the server and on the
 * client: `matchesQuery` reads the parsed fields these properties become,
 * so a card the server matches is one the client filter can match too.
 */
const SEARCHED_PROPERTIES = [
  "FN",
  "N",
  "NICKNAME",
  "EMAIL",
  "TEL",
  "ORG",
  "TITLE",
  "ROLE",
  "CATEGORIES",
  "URL",
  "ADR",
] as const;

/**
 * A card matches when any searched property contains the token,
 * case-insensitively. `i;unicode-casemap` is one of the two collations RFC
 * 6352 requires every server to support, and the one whose case folding
 * comes closest to the client filter's `toLowerCase()`.
 */
function anyPropertyContains(token: string): AddressBookFilter {
  return {
    _attributes: { test: "anyof" },
    "prop-filter": SEARCHED_PROPERTIES.map((name) => ({
      _attributes: { name },
      "text-match": {
        _attributes: { collation: "i;unicode-casemap", "match-type": "contains" },
        _text: token,
      },
    })),
  };
}

function uidMatches(uid: string, matchType: "equals" | "contains"): AddressBookFilter {
  return {
    "prop-filter": {
      _attributes: { name: "UID" },
      "text-match": {
        _attributes: { collation: "i;unicode-casemap", "match-type": matchType },
        _text: uid,
      },
    },
  };
}

/**
 * Whether a filtered query can find this UID as `parseVCard` reports it.
 * parseVCard keeps a UID's backslash escapes while a server compares the
 * unescaped value, xml-js rewrites a literal `&amp;`, a control character
 * makes the request invalid XML, and a card without a UID (read here as "")
 * matches no filter. Such a UID is only ever compared on this side.
 */
function isQueryableUid(uid: string): boolean {
  return uid !== "" && !/[\\&\p{Cc}]/u.test(uid);
}

/**
 * The URL a card is stored at by convention, `<book>/<uid>.vcf`: where
 * `createContact` and most clients put it. Only for a UID made of characters
 * that mean the same in a URL and in a filename. Any other (a slash, a `%`,
 * a `?`) could name something outside the book, so it gets no URL at all
 * rather than an encoded one the server might decode back into a path.
 */
function conventionalCardUrl(bookUrl: URL, uid: string): string | undefined {
  if (!/^[A-Za-z0-9_.:@=+-]+$/.test(uid)) return undefined;
  return `${bookUrl.origin}${bookUrl.pathname.replace(/\/*$/, "/")}${uid}.vcf`;
}

/** Cards that are a group in either spelling, vCard 4's or Apple's. */
const IS_GROUP: AddressBookFilter = {
  _attributes: { test: "anyof" },
  "prop-filter": ["KIND", "X-ADDRESSBOOKSERVER-KIND"].map((name) => ({
    _attributes: { name },
    "text-match": {
      _attributes: { collation: "i;unicode-casemap", "match-type": "contains" },
      _text: "group",
    },
  })),
};

/**
 * The part of a card that a summary shows, as RFC 6352 §10.4 has a request name
 * it: everything but the photo and the properties nothing here reads.
 */
const SUMMARY_DATA = { prop: CONTACT_PROPERTIES.map((name) => ({ _attributes: { name } })) };

/**
 * Whether a server cutting a card down may have changed what is left. sabre/dav
 * writes the rest out anew. It then escapes these properties differently from the
 * card as stored (a URL saved as `a\,b` comes back as `a\\,b`), and joins a social
 * profile's types into one list. Found by comparing both answers over every
 * property read here; the others mean the same either way.
 */
function mayBeRewritten(card: string): boolean {
  return /^(?:[\w-]+\.)?(?:(?:UID|URL|X-ABLABEL|X-SOCIALPROFILE)[;:].*\\|X-SOCIALPROFILE;[^:]*,)/im.test(
    card.replace(/\r?\n[ \t]/g, ""),
  );
}

/** An email as the resolve result reports it: the address, and its type when it has one. */
function emailFields(email: TypedValue): { email: string; emailType?: string } {
  return email.type ? { email: email.value, emailType: email.type } : { email: email.value };
}

/** Splits a query into the tokens a card must contain, all of them, in any field. */
function queryTokens(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * The client-side search rule, and the authority on what a search returns:
 * every token appears somewhere in the contact's searchable text. A
 * server-side query only narrows what this runs over.
 */
function matchesQuery(c: Contact, tokens: string[]): boolean {
  const searchable = [
    c.fullName,
    c.firstName,
    c.lastName,
    c.organization,
    c.title,
    c.role,
    c.nickname,
    ...(c.categories ?? []),
    ...c.emails.map((e) => e.value),
    ...c.phones.map((e) => e.value),
    ...c.urls.map((u) => u.value),
    ...c.addresses.map((a) =>
      [a.street, a.city, a.state, a.postalCode, a.country].filter(Boolean).join(" "),
    ),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return tokens.every((token) => searchable.includes(token));
}

export interface CardDavServiceOptions {
  /**
   * Whether to search and look up contacts with a filtered
   * `addressbook-query` REPORT, so the server returns only the matching
   * cards, rather than fetching the whole book and filtering here. On by
   * default; a server that rejects the REPORT is fallen back from
   * automatically, and this turns it off outright for a server whose
   * filter matching is known to be wrong rather than absent.
   */
  serverSearch?: boolean;
  /**
   * Whether to keep the contacts of whole books between calls and reread a book
   * only when the server lists a different card or etag (see {@link BookCache}).
   * On by default.
   */
  bookCache?: boolean;
  /**
   * Whether to ask for only the properties a summary shows where nothing else is
   * needed, rather than for whole cards with their photos. On by default; a server
   * that rejects such a request is sent the usual one, and this is for one that
   * answers it wrongly.
   */
  partialCards?: boolean;
}

/**
 * A failed REPORT that says nothing about whether the server supports it: a
 * wrong password, a book that is gone, a rate limit, or a server that is down
 * for the moment.
 */
const PASSING_FAILURE = /^Collection query failed: (401|404|410|429|502|503|504) /;

export class CardDavService implements ContactsBackend {
  private client: DAVClient | null = null;
  private config: CardDavConfig;
  /**
   * Whether the server honours a filtered `addressbook-query`. Starts
   * optimistic — RFC 6352 requires the REPORT — and is cleared for the rest
   * of the session the first time the server rejects one, so a server
   * without it costs one failed request, not one per search.
   */
  private serverSearch: boolean;
  private bookCache: BookCache | undefined;
  /** Cleared for the session once a server rejects a request for part of a card. */
  private partialCards: boolean;
  /**
   * Whether the server can find a group by its kind: `true` once it has found
   * one, `false` once it has refused to look. Until then an empty answer may
   * mean that it cannot, so it is checked against the whole book.
   */
  private findsGroups: boolean | undefined;

  constructor(config: CardDavConfig, opts: CardDavServiceOptions = {}) {
    this.config = config;
    this.serverSearch = opts.serverSearch ?? true;
    if (opts.bookCache ?? true) this.bookCache = new BookCache();
    this.partialCards = opts.partialCards ?? true;
  }

  async connect(): Promise<void> {
    try {
      const client = new DAVClient({
        serverUrl: this.config.url,
        credentials: {
          username: this.config.username,
          password: this.config.password,
        },
        authMethod: "Basic",
        defaultAccountType: "carddav",
        fetch: davFetch,
      });
      await client.login();
      this.client = client;
    } catch (error) {
      this.client = null;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private checkDavResponse(response: unknown, action: string, uid: string): void {
    const res = response as { ok?: boolean; status?: number; statusText?: string } | null;
    if (!res || res.ok !== false) return;
    if (res.status === 412) {
      throw new ContactError(
        `Contact ${uid} changed on the server since it was read (etag conflict) — re-read and retry`,
        ErrorCode.CONTACT_CONFLICT,
        uid,
      );
    }
    if (res.status === 404) {
      throw new ContactError(`Contact ${uid} not found`, ErrorCode.CONTACT_NOT_FOUND, uid);
    }
    throw new ContactError(
      `Failed to ${action} contact ${uid}: HTTP ${res.status} ${res.statusText ?? ""}`.trim(),
      ErrorCode.INTERNAL_ERROR,
      uid,
    );
  }

  private async ensureConnected(): Promise<DAVClient> {
    if (!this.client) {
      await this.connect();
    }
    if (!this.client) {
      throw new ConnectionError("Failed to establish CardDAV connection");
    }
    return this.client;
  }

  async listAddressBooks(opts: { includeCounts?: boolean } = {}): Promise<AddressBook[]> {
    const client = await this.ensureConnected();
    try {
      const books = await client.fetchAddressBooks();
      const mapped: AddressBook[] = books.map((book) => ({
        displayName: typeof book.displayName === "string" ? book.displayName : "",
        url: book.url,
        // tsdav parses a bare-integer <getctag> (Nextcloud) as a number. It is
        // still a valid change marker, so keep it, as the string it is typed as.
        // Anything else (xml2js yields {} for an empty <getctag/>) is dropped.
        ...(typeof book.ctag === "string" || typeof book.ctag === "number"
          ? { ctag: String(book.ctag) }
          : {}),
        ...(typeof book.description === "string" ? { description: book.description } : {}),
        ...(typeof book.syncToken === "string" ? { syncToken: book.syncToken } : {}),
      }));
      if (opts.includeCounts) {
        await Promise.all(
          mapped.map(async (book) => {
            const count = await this.countContacts(book.url);
            if (count !== undefined) book.contactCount = count;
          }),
        );
      }
      return mapped;
    } catch (error) {
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Counts the resources in a collection with a single depth-1 PROPFIND asking
   * only for etags — no vCard bodies cross the wire. Returns `undefined` rather
   * than failing when the server refuses, so an unreadable book degrades to a
   * missing count instead of a failed listing.
   */
  async countContacts(url: string): Promise<number | undefined> {
    const client = await this.ensureConnected();
    try {
      const responses = await client.propfind({
        url,
        props: { "d:getetag": {} },
        depth: "1",
      });
      const self = collectionPath(url);
      return responses.filter((r) => r.href && collectionPath(r.href) !== self).length;
    } catch {
      return undefined;
    }
  }

  /**
   * Resolves an address-book reference — a URL or a display name — to a URL.
   *
   * URLs pass through verbatim with no round-trip. Names match case-insensitively
   * and exactly against the account's books; anything else fails with the known
   * names (or, on a duplicate name, the matching URLs) so the caller can correct
   * itself in one step. Fuzzy matching is deliberately absent: "work" silently
   * picking one of two similar books is a data-loss shape on the write paths.
   */
  async findAddressBook(ref: string): Promise<string> {
    if (isUrlRef(ref.trim())) return ref.trim();
    return (await this.findAddressBookEntry(ref)).url;
  }

  /**
   * Resolves a reference to the book's whole entry, so a caller can name what
   * it is about to act on rather than echoing back whatever string it was
   * given. Unlike {@link findAddressBook} this always lists, including for a
   * URL — recovering the display name is the point.
   *
   * A URL the account does not list still resolves: the caller may know about
   * a book we cannot see. It comes back with an empty `displayName` rather
   * than the URL standing in for one, so callers can tell "no name known"
   * from a name.
   */
  async findAddressBookEntry(ref: string): Promise<AddressBook> {
    // Trimmed before matching: a trailing space is an easy thing for a model
    // to produce, and reporting "no book named 'Work '" while listing `Work`
    // as a known name reads as self-contradictory to whoever receives it.
    const trimmed = ref.trim();
    const books = await this.listAddressBooks();
    if (isUrlRef(trimmed)) {
      const match = books.find((b) => collectionPath(b.url) === collectionPath(trimmed));
      return match ?? { displayName: "", url: trimmed };
    }
    const wanted = trimmed.toLowerCase();
    const matches = books.filter((b) => b.displayName.toLowerCase() === wanted);
    if (matches.length === 1) return matches[0];
    if (matches.length === 0) {
      const known = books
        .map((b) => b.displayName)
        .filter(Boolean)
        .join(", ");
      throw new ContactError(
        `No address book named "${ref}". Known address books: ${known || "(none)"}`,
        ErrorCode.ADDRESSBOOK_NOT_FOUND,
      );
    }
    throw new ContactError(
      `Multiple address books are named "${ref}" — pass one of these URLs instead: ${matches
        .map((b) => b.url)
        .join(", ")}`,
      ErrorCode.ADDRESSBOOK_NOT_FOUND,
    );
  }

  /**
   * Creates an address book via extended MKCOL (RFC 5689).
   *
   * tsdav's `makeCollection` cannot be used: it passes no `attributes`, and
   * `davRequest` drops document-level attributes, so its MKCOL body carries
   * undeclared `d:`/`card:` prefixes that a conformant server rejects. The
   * request therefore goes through `davRequest` directly, with the namespace
   * declarations as `_attributes` inside the root element — the same pattern
   * tsdav's own `makeCalendar` uses.
   */
  async createAddressBook(opts: {
    displayName: string;
    description?: string;
    slug?: string;
  }): Promise<{ url: string; displayName: string }> {
    const client = await this.ensureConnected();
    // A book with no display name cannot be addressed by name — which is the
    // point of this whole surface — so creating one is refused rather than
    // quietly given a generated slug and left unreachable.
    if (opts.displayName.trim() === "") {
      throw new ValidationError("displayName cannot be empty", "displayName");
    }
    if (opts.slug !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(opts.slug)) {
      throw new ValidationError(
        `Invalid slug "${opts.slug}" — use lowercase letters, digits and hyphens, starting with a letter or digit`,
        "slug",
      );
    }

    const books = await this.listAddressBooks();
    // A second book with the same display name would make that name ambiguous
    // to findAddressBook on every subsequent call, so duplicates are refused
    // rather than suffixed — that also keeps a retried create from minting one.
    //
    // This snapshot predates the MKCOL, which looks racy but is not: the slug
    // is derived deterministically from the display name, so two concurrent
    // creates of the same name target the same URL and the server fails the
    // loser with 405. The check is a legible early error, not the guard.

    const duplicate = books.find(
      (b) => b.displayName.toLowerCase() === opts.displayName.toLowerCase(),
    );
    if (duplicate) {
      throw new ContactError(
        `An address book named "${duplicate.displayName}" already exists at ${duplicate.url}`,
        ErrorCode.OPERATION_FAILED,
      );
    }

    const homeUrl = (client as { account?: { homeUrl?: string } }).account?.homeUrl;
    if (!homeUrl) {
      throw new ContactError(
        "The account has no address book home URL — cannot derive a location for the new book",
        ErrorCode.OPERATION_FAILED,
      );
    }
    const base = homeUrl.endsWith("/") ? homeUrl : `${homeUrl}/`;
    const taken = new Set(books.map((b) => collectionPath(b.url)));
    if (opts.slug !== undefined && taken.has(collectionPath(base + opts.slug))) {
      // An explicit slug is a request for a specific URL. Suffixing it would
      // hand back a different one than was asked for, observable only by
      // reading the result, so this refuses instead.
      throw new ContactError(
        `A collection already exists at the requested slug "${opts.slug}" (${base}${opts.slug}/)`,
        ErrorCode.OPERATION_FAILED,
      );
    }
    const slug = opts.slug ?? slugify(opts.displayName);
    let candidate = slug;
    for (let n = 2; taken.has(collectionPath(base + candidate)); n++) {
      candidate = `${slug}-${n}`;
    }
    const url = `${base}${candidate}/`;

    try {
      const [response] = await client.davRequest({
        url,
        init: {
          method: "MKCOL",
          headers: {},
          body: {
            "d:mkcol": {
              _attributes: {
                "xmlns:d": "DAV:",
                "xmlns:card": "urn:ietf:params:xml:ns:carddav",
              },
              "d:set": {
                "d:prop": {
                  "d:resourcetype": { "d:collection": {}, "card:addressbook": {} },
                  "d:displayname": opts.displayName,
                  ...(opts.description !== undefined
                    ? { "card:addressbook-description": opts.description }
                    : {}),
                },
              },
            },
          },
        },
      });
      checkDavCollectionResponse(response, "create", url, BOOK_DAV_CHECK);
      return { url, displayName: opts.displayName };
    } catch (error) {
      if (error instanceof ContactError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Renames an address book and/or updates its description via PROPPATCH.
   * At least one of the two must be given — an empty update is a caller bug,
   * not a no-op worth a round trip.
   */
  async renameAddressBook(
    url: string,
    opts: { displayName?: string; description?: string },
  ): Promise<void> {
    if (opts.displayName === undefined && opts.description === undefined) {
      throw new ValidationError("Nothing to change — provide a displayName and/or a description");
    }
    const client = await this.ensureConnected();
    if (opts.displayName !== undefined) {
      // Same rule as createAddressBook: a name two books share is unusable as
      // an `addressBook` reference, and since every contact read is labelled
      // with its book's name, a rename into a collision would break the
      // labels of both books at once. The book itself is exempt, so a
      // case-only rename ("work" -> "Work") still goes through.
      //
      // Unlike create, this check is the only guard. Create's race is closed
      // by the server (a deterministic slug means the losing MKCOL gets a
      // 405), but a PROPPATCH targets each book's own URL, so two concurrent
      // renames to the same name can both pass here and both succeed. That
      // race is accepted: the outcome is the pre-existing duplicate-name
      // state, still recoverable by renaming one of the books again.
      if (opts.displayName.trim() === "") {
        throw new ValidationError("displayName cannot be empty", "displayName");
      }
      const wanted = opts.displayName.toLowerCase();
      const duplicate = (await this.listAddressBooks()).find(
        (b) =>
          b.displayName.toLowerCase() === wanted && collectionPath(b.url) !== collectionPath(url),
      );
      if (duplicate) {
        throw new ContactError(
          `An address book named "${duplicate.displayName}" already exists at ${duplicate.url}`,
          ErrorCode.OPERATION_FAILED,
        );
      }
    }
    try {
      const [response] = await client.davRequest({
        url,
        init: {
          method: "PROPPATCH",
          headers: {},
          body: {
            "d:propertyupdate": {
              _attributes: {
                "xmlns:d": "DAV:",
                "xmlns:card": "urn:ietf:params:xml:ns:carddav",
              },
              "d:set": {
                "d:prop": {
                  ...(opts.displayName !== undefined ? { "d:displayname": opts.displayName } : {}),
                  ...(opts.description !== undefined
                    ? { "card:addressbook-description": opts.description }
                    : {}),
                },
              },
            },
          },
        },
      });
      checkDavCollectionResponse(response, "rename", url, BOOK_DAV_CHECK);
    } catch (error) {
      // No ValidationError branch: the ones this method throws all happen
      // before the try, so a branch for it here would be dead code implying a
      // path that does not exist.
      if (error instanceof ContactError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Deletes an address book collection — and with it every contact inside. */
  async deleteAddressBook(url: string): Promise<void> {
    const client = await this.ensureConnected();
    try {
      const response = await client.deleteObject({ url });
      checkDavCollectionResponse(response, "delete", url, BOOK_DAV_CHECK);
    } catch (error) {
      if (error instanceof ContactError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async fetchContacts(
    addressBookUrl: string,
    opts: { detailLevel?: DetailLevel } = {},
  ): Promise<Contact[]> {
    const detailLevel = opts.detailLevel ?? "summary";
    return (
      (detailLevel === "summary" ? await this.keptContacts(addressBookUrl) : undefined) ??
      (await this.readContacts(addressBookUrl, detailLevel))
    );
  }

  /** The book's contacts as last read, if the server says that nothing in it changed since. */
  private async keptContacts(addressBookUrl: string): Promise<Contact[] | undefined> {
    const book = collectionPath(addressBookUrl);
    if (!this.bookCache?.has(book)) return undefined;
    return this.bookCache.get(book, await this.listCards(addressBookUrl));
  }

  /** Reads a whole book, and keeps its summaries for {@link keptContacts}. */
  private async readContacts(addressBookUrl: string, level: DetailLevel): Promise<Contact[]> {
    const raw =
      (await this.queryVCards(addressBookUrl, "all", level)) ??
      (await this.fetchRawVCards(addressBookUrl));
    const contacts = raw.map((v) => applyDetailLevel(parseVCard(v.data), level));
    if (level === "summary") {
      // The etags are the ones sent along with the cards, so a change made while
      // this read was running cannot be filed under the wrong version.
      this.bookCache?.keep(
        collectionPath(addressBookUrl),
        raw.map(({ url, etag }) => ({ path: collectionPath(url), etag })),
        contacts,
      );
    }
    return contacts;
  }

  /**
   * The groups in a book. Asks the server for just those, unless the book is kept
   * from an earlier read and unchanged.
   */
  async fetchGroups(addressBookUrl: string): Promise<Contact[]> {
    const kept = await this.keptContacts(addressBookUrl);
    if (kept) return kept.filter(isGroup);
    const queried =
      this.findsGroups === false
        ? undefined
        : await this.queryVCards(addressBookUrl, IS_GROUP, "summary");
    if (queried) {
      const groups = queried
        .map((v) => applyDetailLevel(parseVCard(v.data), "summary"))
        .filter(isGroup);
      if (groups.length > 0) this.findsGroups = true;
      if (this.findsGroups) return groups;
    }
    return (await this.readContacts(addressBookUrl, "summary")).filter(isGroup);
  }

  /** Every card in a book with its etag, without bodies: a small fraction of reading the book. */
  private async listCards(url: string): Promise<CardVersion[]> {
    const client = await this.ensureConnected();
    try {
      const responses = await client.propfind({ url, props: { "d:getetag": {} }, depth: "1" });
      const self = collectionPath(url);
      return responses
        .map((r) => ({ path: collectionPath(r.href ?? ""), etag: r.props?.getetag }))
        .filter(({ path }) => path !== self);
    } catch (error) {
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Reads a whole book like {@link fetchContacts}, but keeps each card's URL,
   * etag and raw data alongside the parsed contact. A caller that has to read
   * the book anyway (a group and its members come from the same fetch) can
   * then pass the card back to `updateContact`/`deleteContact` as `located`
   * instead of having the write fetch the same book a second time.
   */
  async fetchBook(
    addressBookUrl: string,
    opts: { detailLevel?: DetailLevel } = {},
  ): Promise<BookEntry[]> {
    const detailLevel = opts.detailLevel ?? "summary";
    return (await this.fetchRawVCards(addressBookUrl)).map((v) => ({
      contact: applyDetailLevel(parseVCard(v.data), detailLevel),
      located: { bookUrl: addressBookUrl, ...v },
    }));
  }

  /**
   * The contacts in one book with this UID: none, one, or more if a server
   * let two cards share it. Tries the cheapest question first: the card at
   * its conventional URL, then the server's UID filter, then the whole book.
   * The UID is compared here whichever one answered.
   *
   * A card found at its URL ends the search, so a second card with the same
   * UID in the same book goes unnoticed then. RFC 6352 §5.1 forbids that
   * state; the same UID in another book is still seen, since every book is asked.
   */
  async findContacts(
    addressBookUrl: string,
    uid: string,
    opts: { detailLevel?: DetailLevel } = {},
  ): Promise<Contact[]> {
    const detailLevel = opts.detailLevel ?? "summary";
    const withUid = (raw: RawVCard[]) =>
      raw
        .map((v) => parseVCard(v.data))
        .filter((c) => c.uid === uid)
        .map((c) => applyDetailLevel(c, detailLevel));

    if (this.serverSearch && isQueryableUid(uid)) {
      const atUrl = withUid(await this.fetchConventionalVCard(addressBookUrl, uid));
      if (atUrl.length > 0) return atUrl;
      // "contains", because some files say "UID: x" and only parseVCard drops that space.
      const queried = await this.queryVCards(addressBookUrl, uidMatches(uid, "contains"));
      if (queried) return withUid(queried);
    }
    return withUid(await this.fetchRawVCards(addressBookUrl));
  }

  /**
   * The card stored at `<book>/<uid>.vcf`, or nothing. A server loads one row
   * for this, where a UID filter makes sabre/dav (Nextcloud) read and parse
   * every card in the book.
   */
  private async fetchConventionalVCard(addressBookUrl: string, uid: string): Promise<RawVCard[]> {
    const url = conventionalCardUrl(new URL(addressBookUrl, this.config.url), uid);
    if (!url) return [];
    const client = await this.ensureConnected();
    try {
      const vcards = await client.fetchVCards({
        addressBook: { url: addressBookUrl } as any,
        objectUrls: [url],
      });
      return vcards.flatMap((v) => (v.data ? [{ url: v.url, etag: v.etag, data: v.data }] : []));
    } catch (error) {
      // tsdav throws for an answer without that card, a 404 included. Anything
      // else (no connection) would fail the next question the same way.
      if (error instanceof Error && /^(Collection query|VCard fetch) failed/.test(error.message)) {
        return [];
      }
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Every card in a book, bodies included: tsdav's etag REPORT followed by a multiget. */
  private async fetchRawVCards(addressBookUrl: string): Promise<RawVCard[]> {
    const client = await this.ensureConnected();
    try {
      const vcards = await client.fetchVCards({
        addressBook: { url: addressBookUrl } as any,
      });
      return vcards.flatMap((v) => (v.data ? [{ url: v.url, etag: v.etag, data: v.data }] : []));
    } catch (error) {
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * The cards in a book matching a filter, or with `"all"` every card, in one
   * `addressbook-query` REPORT that carries the bodies back with it.
   * `undefined` means the server could not be asked — the caller fetches the
   * whole book instead.
   *
   * With `level` "summary" the cards come without what a summary leaves out,
   * where the server supports that, so they must never be written back. Every
   * card is only asked for that way: whole ones are {@link fetchRawVCards}'s job.
   * It has to be this REPORT: sabre/dav, and so Nextcloud, answers a multiget
   * for part of a card with the whole card.
   *
   * A rejected REPORT (tsdav reports any non-2xx as "Collection query
   * failed") marks the server as not supporting partial cards, or if those
   * were not asked for, the query, for the rest of the session, unless its
   * status is about this book or this moment (see {@link PASSING_FAILURE}). A
   * 207 whose entries carry no `address-data` is treated the same way for this
   * call: a server that answered without bodies has not answered the question,
   * and returning nothing would read as "no match".
   */
  private async queryVCards(
    addressBookUrl: string,
    filter: AddressBookFilter | "all",
    level: DetailLevel = "full",
  ): Promise<RawVCard[] | undefined> {
    const partial = level === "summary" && this.partialCards;
    if (!this.serverSearch || (filter === "all" && !partial)) return undefined;
    const client = await this.ensureConnected();
    let responses: Array<{ href?: string; props?: Record<string, any> }>;
    try {
      responses = await client.addressBookQuery({
        url: addressBookUrl,
        props: { "d:getetag": {}, "card:address-data": partial ? SUMMARY_DATA : {} },
        // Without one, tsdav asks for the cards with an FN, as it does in fetchVCards.
        ...(filter === "all" ? {} : { filters: filter }),
        depth: "1",
      });
    } catch (error) {
      if (error instanceof Error && /^Collection query failed/.test(error.message)) {
        if (PASSING_FAILURE.test(error.message)) return undefined;
        // RFC 6352 lets a server refuse to filter on a property. That says nothing
        // about other queries, nor about partial cards.
        if (filter === IS_GROUP) {
          this.findsGroups = false;
          return undefined;
        }
        if (partial) {
          this.partialCards = false;
          return this.queryVCards(addressBookUrl, filter, level);
        }
        this.serverSearch = false;
        return undefined;
      }
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
    const base = new URL(addressBookUrl, this.config.url);
    const entries = responses
      .filter((res) => res.href && collectionPath(res.href) !== collectionPath(addressBookUrl))
      .map((res) => {
        const addressData = res.props?.addressData;
        const data: unknown = addressData?._cdata ?? addressData;
        return {
          url: new URL(res.href as string, base).href,
          etag: res.props?.getetag as string | undefined,
          data: typeof data === "string" ? data : undefined,
        };
      });
    if (entries.some((e) => e.data === undefined)) return undefined;
    return partial
      ? this.withRewrittenCardsReread(addressBookUrl, entries as RawVCard[])
      : (entries as RawVCard[]);
  }

  /**
   * Partial cards with the few {@link mayBeRewritten} ones read again, whole.
   * `undefined` when one of those could not be read.
   */
  private async withRewrittenCardsReread(
    addressBookUrl: string,
    cards: RawVCard[],
  ): Promise<RawVCard[] | undefined> {
    const doubtful = cards.filter((card) => mayBeRewritten(card.data)).map((card) => card.url);
    if (doubtful.length === 0) return cards;
    const client = await this.ensureConnected();
    try {
      const reread = await client.fetchVCards({
        addressBook: { url: new URL(addressBookUrl, this.config.url).href } as any,
        objectUrls: doubtful,
      });
      const whole = new Map(reread.map((card) => [collectionPath(card.url), card]));
      return cards.map((card) => {
        const { etag, data } = whole.get(collectionPath(card.url)) ?? {};
        return data ? { url: card.url, etag, data } : card;
      });
    } catch (error) {
      if (error instanceof Error && /^(Collection query|VCard fetch) failed/.test(error.message)) {
        return undefined;
      }
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async createContact(addressBookUrl: string, contact: Contact): Promise<void> {
    const client = await this.ensureConnected();
    const vCardString = buildVCard(contact);
    try {
      const response = await client.createVCard({
        addressBook: { url: addressBookUrl } as any,
        vCardString,
        filename: `${contact.uid}.vcf`,
      });
      if (response && !(response as any).ok) {
        throw new ContactError(
          `Failed to create contact: ${(response as any).status} ${(response as any).statusText ?? ""}`.trim(),
          ErrorCode.WRITE_FAILED,
        );
      }
    } catch (error) {
      if (error instanceof ContactError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async updateContact(
    addressBookUrl: string,
    uid: string,
    updates: ContactUpdates,
    opts: { located?: LocatedContact; allowGroup?: boolean } = {},
  ): Promise<void> {
    // The tool schema already keeps fullName non-nullable; this guards a direct
    // caller, since a cleared FN would otherwise serialise as "FN:undefined".
    // Checked before this method's own fetch; the tool handler runs the same
    // check ahead of its locate scan so the multi-book path fast-fails too.
    if (updates.fullName === null) {
      throw new ValidationError(FULL_NAME_REQUIRED, "fullName");
    }
    const client = await this.ensureConnected();
    const existing = opts.located ?? (await this.findVCard(addressBookUrl, uid));
    if (!existing) {
      throw new ContactError(`Contact ${uid} not found`, ErrorCode.CONTACT_NOT_FOUND, uid);
    }

    const current = parseVCard(existing.data);
    // A group is edited through update_group, which validates members and
    // keeps the group invariants (no EMAIL, so resolve_contact never returns
    // a list as a person). Checked here, on the card actually read, so no
    // locate path can bypass it.
    if (isGroup(current) && !opts.allowGroup) {
      throw new ValidationError(
        `Contact ${uid} is a group; use update_group to rename it or edit its members`,
        "uid",
      );
    }
    const merged = mergeContactUpdates(current, updates);

    try {
      const response = await client.updateVCard({
        vCard: {
          url: existing.url,
          etag: existing.etag,
          data: buildVCard(merged),
        },
      });
      this.checkDavResponse(response, "update", uid);
    } catch (error) {
      if (error instanceof ContactError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async deleteContact(
    addressBookUrl: string,
    uid: string,
    opts: { located?: LocatedContact } = {},
  ): Promise<void> {
    const client = await this.ensureConnected();
    const existing = opts.located ?? (await this.findVCard(addressBookUrl, uid));
    if (!existing) {
      throw new ContactError(`Contact ${uid} not found`, ErrorCode.CONTACT_NOT_FOUND, uid);
    }

    try {
      const response = await client.deleteVCard({
        vCard: { url: existing.url, etag: existing.etag },
      });
      this.checkDavResponse(response, "delete", uid);
    } catch (error) {
      if (error instanceof ContactError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Text search over one book. The server is asked for the cards containing
   * the query's longest token in any searched property — the most selective
   * single filter RFC 6352 can express, since a `<filter>` has one level of
   * `prop-filter`s and cannot say "every token, each in any property". The
   * client rule then runs over what comes back, so the result is exactly
   * what a whole-book fetch would have produced, from a fraction of the
   * transfer. Without a usable server query, the whole book is fetched.
   */
  async searchContacts(
    addressBookUrl: string,
    query: string,
    opts: { detailLevel?: DetailLevel } = {},
  ): Promise<Contact[]> {
    const tokens = queryTokens(query);
    if (tokens.length === 0) return this.fetchContacts(addressBookUrl, opts);
    const detailLevel = opts.detailLevel ?? "summary";
    const longest = tokens.reduce((a, b) => (b.length > a.length ? b : a));
    const raw =
      (await this.queryVCards(addressBookUrl, anyPropertyContains(longest), detailLevel)) ??
      (await this.fetchRawVCards(addressBookUrl));
    return raw
      .map((v) => parseVCard(v.data))
      .filter((c) => matchesQuery(c, tokens))
      .map((c) => applyDetailLevel(c, detailLevel));
  }

  /**
   * Resolves a name to an email across one book or several. A name the user
   * did not qualify with a book means "whoever I know by that name", so the
   * default caller passes every book; a match filed in "Work" must not go
   * missing because "Personal" happened to sort first.
   */
  async resolveContact(
    addressBook: string | Array<string | BookToSearch>,
    name: string,
    opts: { emailType?: string } = {},
  ): Promise<ResolveContactResult> {
    const refs = (Array.isArray(addressBook) ? addressBook : [addressBook]).map((b) =>
      typeof b === "string" ? { url: b, label: undefined } : b,
    );
    const matches = (
      await Promise.all(
        refs.map(async (ref) =>
          (await this.searchContacts(ref.url, name)).map((c) => ({ contact: c, label: ref.label })),
        ),
      )
    ).flat();
    // A group is never a person to resolve to, even if one has been given an
    // EMAIL by some client. And one UID in two books is one person synced
    // twice, not two candidates: resolve to it once rather than report a
    // false ambiguity. (Writes treat that state as a conflict, because a
    // write has to pick a book.)
    const seen = new Set<string>();
    const persons = matches.filter(({ contact }) => {
      if (isGroup(contact) || contact.emails.length === 0 || seen.has(contact.uid)) return false;
      seen.add(contact.uid);
      return true;
    });
    // Each person is reduced to the one address the caller would send to. A
    // person with no address of the requested type drops out rather than
    // falling back to another type: "her work email" answered with her home
    // one is a wrong answer that looks like a right one.
    const withEmail = persons.flatMap((m) => {
      const email = pickPreferred(m.contact.emails, opts.emailType);
      return email ? [{ ...m, email }] : [];
    });
    if (withEmail.length === 0) {
      return {
        status: "not_found",
        message:
          opts.emailType && persons.length > 0
            ? `No contact matching "${name}" has a "${opts.emailType}" email`
            : `No contact with email found matching "${name}"`,
      };
    }
    if (withEmail.length === 1) {
      const { contact: c, email } = withEmail[0];
      return {
        status: "resolved",
        fullName: c.fullName,
        ...emailFields(email),
      };
    }
    // Candidates carry their book's label when one was given, so a caller can
    // pass it back — the same contract every other read path keeps.
    const candidates = [...withEmail]
      .sort((a, b) => a.contact.fullName.localeCompare(b.contact.fullName))
      .map(({ contact: c, email, label }) => ({
        fullName: c.fullName,
        ...emailFields(email),
        uid: c.uid,
        ...(label ? { addressBook: label } : {}),
      }));
    return { status: "ambiguous", candidates };
  }

  /**
   * Finds which of the given books holds a UID. Used when a caller names a
   * contact but not its book. A UID is meant to be unique across an account,
   * so one hit is the answer; two is a state this cannot safely act on (the
   * write would land on whichever book came first), so it fails naming both
   * so the caller can pass one explicitly.
   */
  async locateContact(uid: string, books: Array<string | BookToSearch>): Promise<LocatedContact> {
    const refs = books.map((b) => (typeof b === "string" ? { url: b, label: b } : b));
    const hits = (
      await Promise.all(
        refs.map(async (ref) => {
          const found = await this.findVCard(ref.url, uid);
          return found ? { bookUrl: ref.url, label: ref.label, ...found } : undefined;
        }),
      )
    ).filter((hit): hit is LocatedContact & { label: string } => hit !== undefined);
    if (hits.length === 1) {
      const { label: _label, ...located } = hits[0];
      return located;
    }
    if (hits.length === 0) {
      throw new ContactError(
        `Contact ${uid} not found in any address book`,
        ErrorCode.CONTACT_NOT_FOUND,
        uid,
      );
    }
    // The contact was found, twice: CONTACT_CONFLICT, not NOT_FOUND, so a
    // caller that offers to create a missing contact does not do so here.
    throw duplicateContactError(
      uid,
      hits.map((h) => h.label),
    );
  }

  /**
   * Moves contacts to another address book with DAV `MOVE`.
   *
   * `MOVE` is used rather than create-then-delete because it is atomic per
   * contact: a create/delete pair that fails between the two steps leaves the
   * same contact in both books, which is exactly the state a move is supposed
   * to avoid. It also relocates the stored vCard bytes untouched, so nothing
   * depends on parse/serialize fidelity.
   *
   * The UID is deliberately preserved: a moved contact is the same person
   * filed somewhere else, not a new one, so anything already referring to that
   * UID stays correct.
   */
  async moveContacts(
    fromUrl: string,
    toUrl: string,
    uids: string[],
  ): Promise<ContactTransferOutcome> {
    const sources = await this.loadTransferSources(fromUrl, toUrl, uids);
    const transferred: ContactTransferred[] = [];
    const failed: ContactTransferFailure[] = [];

    for (const uid of new Set(uids)) {
      const source = sources.get(uid);
      if (!source) {
        failed.push({ uid, message: `Contact ${uid} not found in the source address book` });
        continue;
      }
      if (source.isGroup) {
        failed.push({ uid, message: groupTransferRefusal(uid) });
        continue;
      }

      try {
        const destination = this.transferDestination(toUrl, source.url);
        let response = await this.davMove(source.url, destination, source.etag);

        // A 412 here is ambiguous: either the source changed since it was read
        // (If-Match) or Overwrite: F refused an existing destination. Re-read
        // and retry once, which resolves the first case; a second 412 is the
        // second case and is reported as such.
        if (response.status === 412) {
          const fresh = await this.findVCard(fromUrl, uid);
          if (!fresh) {
            // The contact left the source between the batch read and this
            // retry. Falling through would report the generic 412 message,
            // which names the two causes this is not.
            failed.push({
              uid,
              message: `Contact ${uid} is no longer in the source address book — it was moved or deleted while this batch was running`,
            });
            continue;
          }
          response = await this.davMove(fresh.url, destination, fresh.etag);
        }

        if (!response.ok) {
          failed.push({ uid, message: this.transferFailureMessage("move", uid, response) });
          continue;
        }
        transferred.push({ uid });
      } catch (error) {
        failed.push({ uid, message: error instanceof Error ? error.message : String(error) });
      }
    }

    return { transferred, failed };
  }

  /**
   * Copies contacts into another address book, giving each copy a fresh UID.
   *
   * The new UID is the point of the operation rather than an implementation
   * detail: a copy is a second, independent vCard, and two vCards sharing a
   * UID within one account is a sync hazard — servers and clients key on UID,
   * so the pair can be silently merged or one of them dropped. Desktop clients
   * mint a new UID when duplicating a card for the same reason. The new UID is
   * returned so the caller can address the copy immediately.
   *
   * The vCard is round-tripped through `parseVCard`/`buildVCard` rather than
   * having its UID line rewritten in the raw text, because that round trip is
   * already the codebase's contract (it is what `updateContact` relies on) and
   * preserves `PHOTO` and unknown properties.
   */
  async copyContacts(
    fromUrl: string,
    toUrl: string,
    uids: string[],
  ): Promise<ContactTransferOutcome> {
    const sources = await this.loadTransferSources(fromUrl, toUrl, uids);
    const transferred: ContactTransferred[] = [];
    const failed: ContactTransferFailure[] = [];

    for (const uid of new Set(uids)) {
      const source = sources.get(uid);
      if (!source?.data) {
        failed.push({ uid, message: `Contact ${uid} not found in the source address book` });
        continue;
      }
      if (source.isGroup) {
        failed.push({ uid, message: groupTransferRefusal(uid) });
        continue;
      }

      try {
        const copy: Contact = { ...parseVCard(source.data), uid: randomUUID() };
        await this.createContact(toUrl, copy);
        transferred.push({ uid, newUid: copy.uid });
      } catch (error) {
        failed.push({ uid, message: error instanceof Error ? error.message : String(error) });
      }
    }

    return { transferred, failed };
  }

  /**
   * Reads the named cards in one multiget, at `<book>/<uid>.vcf`: where
   * `createContact` and most clients store a card. All or nothing: unless every
   * URL holds the card with exactly that UID, the answer is `undefined` and the
   * caller reads the whole book, the only way to find a card stored under
   * another name and to tell it from one that does not exist.
   *
   * If two cards in the book share a UID, the one at this URL is returned and
   * the other goes unnoticed. RFC 6352 §5.1 forbids that state.
   */
  async fetchNamed(addressBookUrl: string, uids: string[]): Promise<BookEntry[] | undefined> {
    const wanted = [...new Set(uids)];
    if (wanted.length === 0) return [];
    if (!this.serverSearch || wanted.length > MAX_NAMED || !URL.canParse(addressBookUrl)) {
      return undefined;
    }
    // Only characters that a URL never encodes: any other UID could be spelled
    // differently in the server's answer, or name something outside the book.
    if (!wanted.every((uid) => /^[A-Za-z0-9_.-]+$/.test(uid))) return undefined;
    const { origin, pathname } = new URL(addressBookUrl);
    const base = `${origin}${pathname.replace(/\/*$/, "/")}`;

    const client = await this.ensureConnected();
    let vcards: Awaited<ReturnType<DAVClient["fetchVCards"]>>;
    try {
      vcards = await client.fetchVCards({
        addressBook: { url: addressBookUrl } as any,
        objectUrls: wanted.map((uid) => `${base}${uid}.vcf`),
      });
    } catch (error) {
      // tsdav throws when any one card is not there, and when the server refuses
      // the request. Without a connection, reading the book would fail as well.
      if (error instanceof Error && /^(Collection query|VCard fetch) failed/.test(error.message)) {
        return undefined;
      }
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
    const byUid = new Map<string, BookEntry>();
    for (const { url, etag, data } of vcards) {
      if (!data) continue;
      const contact = applyDetailLevel(parseVCard(data), "summary");
      byUid.set(contact.uid, { contact, located: { bookUrl: addressBookUrl, url, etag, data } });
    }
    const found = wanted.flatMap((uid) => byUid.get(uid) ?? []);
    return found.length === wanted.length ? found : undefined;
  }

  /**
   * Validates a transfer and reads its source cards once: the named ones, or
   * the whole book when {@link fetchNamed} cannot find them all.
   *
   * One read for the whole batch rather than one per contact: the
   * per-contact lookup path scans every vCard in the book, so a ten-contact
   * move would otherwise re-read the entire book ten times.
   */
  private async loadTransferSources(
    fromUrl: string,
    toUrl: string,
    uids: string[],
  ): Promise<Map<string, TransferSource>> {
    if (uids.length === 0) {
      throw new ValidationError("uids must name at least one contact", "uids");
    }
    if (collectionPath(fromUrl) === collectionPath(toUrl)) {
      throw new ValidationError(
        "The source and target address books are the same — pick a different target",
        "targetAddressBook",
      );
    }

    const client = await this.ensureConnected();
    try {
      const named = await this.fetchNamed(fromUrl, uids);
      const vcards =
        named?.map((entry) => entry.located) ??
        (await client.fetchVCards({ addressBook: { url: fromUrl } as any }));
      const byUid = new Map<string, TransferSource>();
      for (const vcard of vcards) {
        if (!vcard.data) continue;
        const parsed = parseVCard(vcard.data);
        if (parsed.uid) {
          byUid.set(parsed.uid, {
            url: vcard.url,
            etag: vcard.etag,
            data: vcard.data,
            isGroup: isGroup(parsed),
          });
        }
      }
      return byUid;
    } catch (error) {
      if (error instanceof ContactError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** The destination URL for a moved vCard: the target book plus its filename. */
  private transferDestination(toUrl: string, sourceUrl: string): string {
    const filename = new URL(sourceUrl, this.config.url).pathname.split("/").pop();
    if (!filename) {
      throw new ContactError(
        `Cannot derive a filename from ${sourceUrl}`,
        ErrorCode.OPERATION_FAILED,
      );
    }
    const resolved = new URL(toUrl, this.config.url).toString();
    // A collection URL must end in "/" before joining: RFC 3986 relative
    // resolution replaces the last segment of a base that does not, so
    // ".../work" + "u1.vcf" resolves to ".../u1.vcf" — one directory above the
    // target book. findAddressBook returns a URL ref verbatim, so a caller
    // writing the book URL without a trailing slash reaches here directly.
    const base = resolved.endsWith("/") ? resolved : `${resolved}/`;
    return new URL(filename, base).toString();
  }

  /**
   * Issues the `MOVE`. tsdav exposes no move helper, so this goes out through
   * `fetch` with Basic auth — the same approach cal-mcp's `moveEvent` uses.
   * `Overwrite: F` keeps a move from silently clobbering a contact already
   * filed under that name in the target.
   */
  private async davMove(
    sourceUrl: string,
    destination: string,
    etag?: string,
  ): Promise<{ ok: boolean; status: number; statusText: string }> {
    const headers: Record<string, string> = {
      Authorization: `Basic ${Buffer.from(`${this.config.username}:${this.config.password}`).toString("base64")}`,
      Destination: destination,
      Overwrite: "F",
    };
    if (etag) headers["If-Match"] = etag;

    // No trailing-slash normalisation here, unlike transferDestination:
    // sourceUrl is always an object URL (.../<uid>.vcf) from fetchVCards, not
    // a collection reference, so there is no last segment to lose. The
    // asymmetry is deliberate — the sibling function got this wrong.
    const response = await fetch(new URL(sourceUrl, this.config.url).toString(), {
      method: "MOVE",
      headers,
    });
    return { ok: response.ok, status: response.status, statusText: response.statusText };
  }

  private transferFailureMessage(
    action: "move" | "copy",
    uid: string,
    response: { status: number; statusText: string },
  ): string {
    if (response.status === 412) {
      return `Failed to ${action} contact ${uid}: a contact already exists at that name in the target address book, or the source changed while it was being read (HTTP 412)`;
    }
    if (response.status === 403) {
      return `Failed to ${action} contact ${uid}: the server refused it — the source or target address book may be read-only (HTTP 403)`;
    }
    return `Failed to ${action} contact ${uid}: HTTP ${response.status} ${response.statusText}`.trim();
  }

  async disconnect(): Promise<void> {
    this.client = null;
  }

  private async findVCard(addressBookUrl: string, uid: string): Promise<RawVCard | undefined> {
    // The server is asked for that UID alone; the whole book is the fallback.
    // The UID is re-checked on what comes back either way: the query's
    // collation is case-insensitive, and UIDs are not.
    const raw =
      (await this.queryVCards(addressBookUrl, uidMatches(uid, "equals"))) ??
      (await this.fetchRawVCards(addressBookUrl));
    return raw.find((v) => parseVCard(v.data).uid === uid);
  }
}
