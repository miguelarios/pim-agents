# Changelog

## 2.0.0 (2027-01-01)

- **Breaking: `list_contacts` returns 100 contacts at a time** (#238, #252), sorted by name, instead of the whole address book. The new `total` says how many match, and the new optional `limit` and `offset` reach the rest. A caller that relies on getting everything has to pass a `limit` above `total`.
- **Listing and searching contacts leaves the photos on the server** (#230, #251): 0.26 MB instead of 3.2 MB for 605 contacts, one in five with a photo. New optional `CARDDAV_PARTIAL_CARDS=off` turns this off, for a server that answers such a request wrongly.
- **`list_groups` downloads only the groups** (#240, #251). An account without any still reads its address books once.
- **Optional GitHub sign-in over HTTP** (#247, #248), so the server can be put on a public URL. Off by default. See [docs/oauth.md](../../docs/oauth.md).
- **Contacts queries reuse the open connection** (#239, #250) instead of opening a new one each, which saves about two round trips per query to a distant server. A query that finds its connection just closed is sent once more; nothing that writes ever is.
- Requires `@miguelarios/pim-core` 2.4.0.

## 1.1.4 (2026-12-25)

Speed. Times are from a test bench.

- **`get_contact` looks up the one contact** (#214, #223) instead of downloading every address book: 0.2 s instead of 4.1 s with 12,000 contacts. If two cards in one book share a UID, which the standard forbids, the one stored under that UID is now returned instead of a conflict error.
- **Moving, copying and grouping contacts reads only the contacts named** (#226, #228): 44 ms instead of 4.3 s to move one with 12,000 contacts.
- **An address book is downloaded again only when it changed** (#215, #224). Every call asks the server for the version of every contact, and kept contacts are used only if all match. New optional `CARDDAV_BOOK_CACHE=off` turns this off.
- Requires `@miguelarios/pim-core` 2.3.1.

## 1.1.3 (2026-12-21)

- **Delete confirmations read as plain questions** (#198, #202). `delete_contact` names the contact without its UID, and every answer is labelled with its action ("Delete it?", "Delete the group?") instead of "Set to true to proceed with this irreversible operation.". Comes from `@miguelarios/pim-core` 2.2.0, now required.

## 1.1.2 (2026-12-10)

- **Tool output is compact JSON** (#184). The text block of every result drops its indentation, about a third fewer bytes in a large result. The data and `structuredContent` are unchanged. Comes from `@miguelarios/pim-core` 2.1.1.

## 1.1.1 (2026-11-19)

- Depends on `@miguelarios/pim-core` 2.0.0. Nothing card-mcp does changes: the breaking change in core is how it reads the time zone, which card-mcp does not use.

## 1.1.0 (2026-11-15)

- **`resolve_contact` and `get_group` use a contact's preferred email** (#159, #160). Both used to answer with the first EMAIL on the card, ignoring the preferred one (vCard 3 `TYPE=pref`, vCard 4 `PREF=1`) that Apple clients and Nextcloud default to. They now take the preferred email, else the first. This applies to a single `resolve_contact` match, to each `ambiguous` candidate, and to each `get_group` member.
- **New optional `emailType` input on `resolve_contact`** (e.g. `"work"`, `"home"`, case-insensitive). It picks the preferred email of that type, else the first of that type. A contact with no email of that type is not a match: the result is `not_found`, or the contact drops out of the candidates. An address of another type is never returned in its place. It matches the type `get_contact` reports, where an Apple custom label (such as "Company") replaces the TYPE.
- **New optional `emailType` output field** on `resolved` results and on `ambiguous` candidates. It names the type of the address picked, and is omitted when that address has none.

## 1.0.0 (2026-10-18)

First stable release. The public contract, and what a minor or patch may change from here, is in [`docs/versioning.md`](../../docs/versioning.md).

- **Breaking: requires Node.js 22.12.0 or newer** (was 20.19.0). Node 20 reached end of life in April 2026, and raising the floor after 1.0 would need a major release (#150).
- **Breaking: the last three snake_case parameters are camelCase** (#150): `detail_level` → `detailLevel` (`list_contacts`, `get_contact`), `include_counts` → `includeCounts` (`list_address_books`) and `include_groups` → `includeGroups` (`list_contacts`). Every parameter and output field across the three servers is now camelCase.
- A refused contact create is `WRITE_FAILED` with the HTTP status, and a CardDAV read's HTTP error is classified by its status rather than by words in the server's reply (pim-core).
- Bumped `@miguelarios/pim-core` to `^1.0.0`.

## 0.13.0 (2026-10-18)

- **Editing a contact keeps its preferred email, phone, address and URL** (#144). Contacts expose `pref` on those values, and `create_contact` / `update_contact` accept it. Previously every update, even a title-only one, dropped `TYPE=pref` from the stored card.
- `delete_contact`'s confirmation names the contact (or group) and its address book, e.g. *Permanently delete contact "Alice Smith" (…) from address book "PIM-Test"?*, instead of only a UID. An unknown UID now fails with `CONTACT_NOT_FOUND` before any prompt.
- `list_address_books` works on servers that send a numeric `getctag`, such as Nextcloud with older tsdav (#93).
- An unreachable server is reported as a retryable `CONNECTION_FAILED` naming the cause, instead of `INTERNAL_ERROR: fetch failed`.
- Bumped `@miguelarios/pim-core` to `^0.16.0`. Requires Node.js 20.19.0 or newer.

## 0.12.0 (2026-10-07)

- Runs over Streamable HTTP as well as stdio: set `PIM_MCP_TRANSPORT=http` (see the README's "Over Streamable HTTP"). stdio stays the default and is unchanged on the wire.
- The CardDAV service is created once at startup and shared by every server instance, since over HTTP an instance is built per request or per session. Previously each instance built its own, with its own signal handlers — and over stdio a client that probes for 2026-07-28 before falling back to the 2025 handshake already got two. A configuration error now stops the process at startup instead of surfacing on the first connection.
- Bumped `@miguelarios/pim-core` dependency to `^0.15.0` for `serve`. The previous `^0.10.0` excluded every later core release, so the package was still built and tested against core 0.10.0 from npm.
- Documentation: a Docker guide (`docs/docker.md`); this README gains an "Over HTTP and in Docker" section; `docs/tools/card-mcp.md` now documents the five group tools, which it was missing, and says what an omitted `addressBook` really does — reads cover every book, not the first.

## 0.11.0 (2026-09-14)

- **Search and UID lookup run on the server** (#52). `list_contacts` with a query,
  `resolve_contact`, and the book lookup behind `update_contact`, `delete_contact` and the
  group tools used to fetch every card in the book (two round trips per book) and filter
  here. They now send one filtered `addressbook-query` REPORT that returns only the
  matching cards, bodies included: a search asks for its longest token in any searched
  property, a lookup asks for the UID. The client-side rule still runs over what comes
  back, so results are exactly what the whole-book path returned. A server that rejects
  the REPORT is fallen back from for the rest of the session; `CARDDAV_SERVER_SEARCH=off`
  turns it off outright.

## 0.10.1 (2026-09-13)

- **`rename_address_book` refuses a name another book already has** (#79). It applied
  none of the duplicate check `create_address_book` does, so a rename could leave two books
  with the same display name — and since every contact read is labelled with its book's
  name, that made the labels of both books unusable as an `addressBook` reference until
  one was renamed again. The check is case-insensitive and exempts the book itself, so a
  case-only rename still goes through. An empty name is refused for the same reason it is
  on create: a nameless book cannot be addressed by name.
- **Group writes no longer re-read the book they just loaded** (#80). `update_group` and
  `delete_group` fetched the book to find the group, then fetched it again inside the
  write to find the card's URL and etag. The card found by the first read is now passed
  through, and when no `addressBook` is named and the account has several, the lookup
  that located the card is enough on its own: a rename, removal or delete fetches no book
  at all. Adding members still reads the book once, to validate them.
- `CardDavService.fetchBook` reads a book like `fetchContacts` but keeps each card's URL,
  etag and raw data alongside the parsed contact.

## 0.10.0 (2026-09-05)

- **Contact groups** (#60): `list_groups`, `get_group`, `create_group`, `update_group` and
  `delete_group`. A group is a vCard with `KIND:group` whose `MEMBER` lines name other
  contacts by UID; `get_group` resolves those to name and first email, and reports UIDs the
  book no longer holds as `missingMembers` rather than dropping them. Membership is
  validated against the group's own book, because that is the only place a server lets a
  group point: a UID from another book would be a dangling reference, and nested groups
  are refused. `delete_group` confirms first, naming the group and its member count, and
  deletes only the group card. `list_contacts` hides groups unless `include_groups` is set.
- Requires `@miguelarios/pim-core` 0.10.0 for the `kind` and `members` fields on `Contact`.

## 0.9.0 (2026-09-05)

- **Every book is searched when none is named.** `list_contacts`, `get_contact` and
  `resolve_contact` used to default to the first address book, so a name filed in `Work`
  went missing whenever `Personal` sorted first. Each returned contact now carries an
  `addressBook` label (display name, or URL for a nameless book) that can be passed back
  to any contact tool. `update_contact` and `delete_contact` on an unqualified UID locate
  the contact's book first via the new `CardDavService.locateContact`, and refuse to guess
  when two books hold the same UID; a single-book account skips the lookup.
  `create_contact` keeps the first-book default: a new contact has to land somewhere.

## 0.8.0 (2026-09-05)

- **`update_contact` can clear a field.** Absent keeps the stored value, `null` clears it,
  a value replaces it. Before this a stale phone or note could not be removed short of
  deleting and recreating the contact. Multi-valued fields that are required on `Contact`
  (`emails`, `phones`, `addresses`, `urls`) clear to an empty list; everything else is
  dropped from the card. `fullName` is not nullable — `FN` is required by every vCard
  version.
- `create_contact` and `update_contact` accept `middleName`, `namePrefix`, `nameSuffix`,
  `orgUnits` and `socialProfiles`, which the parser already round-tripped but no tool
  could write.
- Requires `@miguelarios/pim-core` 0.9.1, which keeps `orgUnits` on the card when
  `organization` is cleared.

## 0.7.0 (2026-08-29)

- `move_contacts` — move contacts to another address book (#58). Issues a DAV `MOVE` per
  contact, which is atomic: a create-then-delete pair failing between its two steps would
  leave the contact in both books, the one state a move exists to avoid. `Overwrite: F`
  keeps it from clobbering a contact already filed under that name in the target. Each
  contact keeps its UID — a moved contact is the same person, filed somewhere else.
- `copy_contacts` — copy contacts into another address book, leaving the originals in place
  (#59). Each copy is a new vCard and gets a **new UID**, returned as `newUid`: two vCards
  sharing a UID inside one account is a sync hazard, since servers and clients key on UID
  and can silently merge the pair or drop one of them.
- Both take a batch of UIDs and read the source book once for the whole batch — the
  per-contact lookup scans every vCard in the book, so a per-call form would re-read the
  entire book once per contact. A batch can partly succeed, so the result reports per
  contact (`transferred[]`, plus `failed[]` when something did not make it) rather than
  failing whole on one unknown UID.
- Both require *both* address books, unlike the single-contact tools' optional
  `addressBook`: moving out of whichever book happened to sort first is not a thing a caller
  can mean. Either end accepts a display name or a URL, and transferring into the source
  book is refused.
- Neither asks for confirmation. A move relocates and a copy adds; nothing is destroyed.

## 0.6.1 (2026-08-29)

- Collection-level DAV responses (MKCOL, PROPPATCH, DELETE) are now judged by
  `checkDavCollectionResponse` from `@miguelarios/pim-core` instead of a private copy of the
  same logic. Behaviour and error messages are unchanged — the existing tests pass untouched —
  but the code that exists to distrust tsdav's response shapes (`ok` is `!responseBody.error`,
  and a propstat-level PROPPATCH failure leaves the mapped `status` at the transport's 207)
  now has one implementation shared with cal-mcp rather than two to keep in step (#71).

## 0.6.0 (2026-08-24)

- Four address book management tools: `list_address_books` (metadata plus opt-in per-book
  contact counts), `create_address_book` (extended MKCOL; refuses duplicate display
  names), `rename_address_book` (PROPPATCH displayname/description), and
  `delete_address_book` (destroys the book and its contacts; asks for confirmation with
  the book's name and contact count) (#54, #55, #56, #57).
- Every `addressBook` parameter now accepts a display name (e.g. `Work`) as well as a
  URL. Names match exactly, case-insensitively; an unknown name fails listing the known
  names, and a duplicated name fails listing the matching URLs.
- Collection-level DAV responses are judged on numeric statuses including the raw
  propstat statuses — never on tsdav's `ok`, which reports `true` for a 207 wrapping a
  failed propstat.

## 0.5.0 (2026-08-07)

_Backfilled — this release shipped without a changelog section._

- Adopted MCP protocol revision 2026-07-28 (`@modelcontextprotocol/server` v2): tool
  titles, all four behaviour annotations, output schemas with validated
  `structuredContent`, while still serving 2025-era clients from the same definitions.
- `delete_contact` now asks the user to confirm via the spec's multi round-trip request
  pattern (`PIM_MCP_CONFIRM=off` bypasses it).

## 0.4.0 (2026-07-10)

- **BREAKING (behavioral):** `update_contact` no longer silently drops `PHOTO`, structured-name parts, `ORG` units, and social-profile fields on update — this is strictly a fix, but `Contact` payloads now include previously-missing fields such as `middleName` and `orgUnits` that callers should expect to see (PR #5, `fix/contact-roundtrip`).
- `update`/`delete` operations now surface the underlying HTTP error instead of failing silently; the CardDAV client resets itself after a failed login instead of getting stuck (PR #6, `fix/carddav-http-errors`).
- `delete_contact` now declares `destructiveHint: true` and read-only tools declare `readOnlyHint: true`, so MCP clients can gate destructive calls (PR #12, `fix/email-security`, tool-annotations sweep).
- The MCP `Server` constructor now reads its version from `package.json` at runtime instead of a stale hardcoded string (was `0.1.0`), so it can't drift from the real package version again (PR #3, `chore/hygiene-sweep`).
- Corrected the `@miguelarios/pim-core` dependency range to match the version actually required (PR #3, `chore/hygiene-sweep`).
- Bumped `@miguelarios/pim-core` dependency to `^0.7.0`.

Earlier releases: see git tags and docs/superpowers/specs/.
