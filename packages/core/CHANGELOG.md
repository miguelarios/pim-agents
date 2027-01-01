# Changelog

## 2.4.0 (2027-01-01)

- **GitHub sign-in for the HTTP transport** (#247, #248). Set five `PIM_MCP_*` variables and the server requires OAuth sign-in from the GitHub accounts you list. Off by default, and stdio is unaffected. See [docs/oauth.md](../../docs/oauth.md).
- **A refused request with a large body no longer hangs the next request on the same connection** (#248).
- **New `davFetch`** (#239, #250): `fetch` for CalDAV and CardDAV that keeps the connection open after a `REPORT`.
- **New `CONTACT_PROPERTIES`** (#230, #251): the vCard properties `parseVCard` reads into fields, for asking a server for just those.

## 2.3.1 (2026-12-25)

- **Times are formatted about ten times faster** (#236, #237). The date formatter for each time zone is built once instead of for every time shown. Showing 1,000 events takes 24 ms instead of 231 ms, and uses far less memory. The output is the same.
- **An old repeating event is expanded from near the requested range** (#229, #233), not from its first occurrence. It helps with calendar servers that return a repeating event's rule instead of its dates. The occurrences are the same.

## 2.3.0 (2026-12-21)

- **New `chooseDestructive(ctx, key, message, { choices, default, title })`** (#198, #204). It is a confirmation where the user picks one of several ways to go ahead instead of answering yes or no. The question is a titled single-select with **Cancel** added at the end and the caller's `default` pre-selected. Cancel, decline, and any answer that wasn't offered all return `CONFIRMATION_DECLINED`. With `PIM_MCP_CONFIRM=off`, the default is taken.

## 2.2.0 (2026-12-21)

- **Confirmation questions read as plain questions** (#198, #199, #202). `confirmDestructive(ctx, key, message, { title })` labels the answer field with the action ("Send it?", "Delete the series?"; "Proceed?" by default) and drops the field description "Set to true to proceed with this irreversible operation.", which clients printed verbatim. The answer is still a boolean `confirm`.
- **New `promptText(text, max?)`**: puts data from a message, event or contact inside a confirmation safely. It keeps the text on one line, replaces double quotes and caps the length, so a crafted subject or title can't break the question and push what follows out of view.

## 2.1.3 (2026-12-17)

- **Events in the hours before a DST change are written at the right local time** (#193, #200). Converting a UTC time into a zone looked up the zone's offset as if the UTC clock were local time, so in the hours between the change in UTC and in local time (8 PM to 2 AM in Chicago) the offset came from the wrong side: 2027-03-14T05:30Z was written as 00:30 instead of 23:30 CST. Applies to created and updated events and to series made all-day. A fall-back's first repeated hour is written in daylight time, as RFC 5545 reads it, and a spring-forward's skipped hour is never written.

## 2.1.2 (2026-12-10)

- **Event times use the runtime's own time-zone rules** (#177, #192). VTIMEZONE definitions are now built from Node's IANA data through `Intl`, on first use of each zone, instead of a bundled 2018 copy (`@touch4it/ical-timezones`, now removed). In about 39 zones the two disagreed, so events were written an hour off; for example 18:00Z in `America/Vancouver` in January 2027 came out as 10:00 instead of 11:00. Every zone matches `Intl` from 1970 to 2050; after 2050, rules still in force carry on.
- **`isWritableTimezone` accepts every IANA zone the runtime knows**, spelled as IANA spells it. `Europe/Kyiv`, `EST`, `Etc/GMT+5` and `America/Vancouver` are now writable; Windows names, other spellings and outdated embedded definitions still are not.

## 2.1.1 (2026-12-10)

- **`structured()` writes its text block as compact JSON** (#184, #190), with no indentation. Clients that read the text block, which most put straight into the model's context, get the same data in about a third fewer bytes. `structuredContent` is unchanged.

## 2.1.0 (2026-11-23)

- **New `isWritableTimezone(tzid, ics?)`** (#176): whether an event can be written in a zone and read back the same. That means UTC, or a zone the bundled data has under that exact name with the same UTC offsets as `Intl`, compared weekly over four years, and as the event's own embedded VTIMEZONE when `ics` is given.
- **`updateMasterEventIcs` moves the RRULE's day parts with a moved start** (#175), when they named the old start's day:
  - `BYDAY`: the weekday moves, and an ordinal is recomputed from the new date.
  - `BYMONTHDAY`, and `BYMONTH` in yearly rules, move with the date.
  - Rules that already include the new day, or use `BYSETPOS`, are left alone, and so is `UNTIL`.
- **A series moving to another zone takes its slots with it** (#176). EXDATE, RDATE and RECURRENCE-ID values in the series' own zone keep their wall-clock offset and move into the new zone, even when the instant doesn't change.
- **UTC aliases are written as `Z` times** (#176), never with a `TZID` (RFC 5545 §3.3.5).
- **`splitRecurrenceIcs` starts the new series at the cut occurrence in the series' own zone** (#176). It used to write an unresolvable zone (an embedded custom VTIMEZONE, an unknown TZID) as UTC.

## 2.0.0 (2026-11-19)

- **Breaking: `getTimezone()` reports the zone Node runs in, set by `TZ`, and no longer reads `PIM_TIMEZONE`** (#171). An unknown `TZ` reports `"UTC"`, the zone Node then uses. A leftover `PIM_TIMEZONE` logs a one-time warning to stderr.
- **`updateMasterEventIcs` converts a recurring series between all-day and timed** (#173). EXDATE and RDATE values and override RECURRENCE-IDs move with DTSTART by kind:
  - **Timed to timed:** by the instant delta, as before.
  - **All-day to all-day:** by whole days.
  - **Across kinds:** keeping their day offset, at the new start's time and zone, or as the local date.

  Their TZID/VALUE parameters change only when their type does. On a change of kind, the RRULE's `UNTIL` converts too and keeps the series' last day.

## 1.2.1 (2026-11-18)

- **All-day values are written with one `VALUE=DATE`** (#167). `updateMasterEventIcs`, `createExceptionComponent`, `addExdateToIcs` and `splitRecurrenceIcs` added the parameter on top of the one ical.js writes for a date, producing `DTSTART;VALUE=DATE;VALUE=DATE:…`. Stored data that already has it still parses, and an update rewrites it once.
- **`updateMasterEventIcs` with a `start` and no `end` moves DTEND too** (#167), keeping the event's wall-clock length (whole days, at least one, for an all-day result). It used to move only DTSTART, so the event could end before it started.

## 1.2.0 (2026-11-17)

- **New `parseInTimezone(value, timeZone)`** (#164). Reads a caller's date or date-time as the instant it means in a zone:
  - A date or year-month is midnight.
  - A date-time with no offset (`T` or space) is wall-clock time.
  - `Z` and offsets are kept.
  - DST is disambiguated as Temporal's "compatible" mode does: the earlier instant in an overlap, and forward by the gap in a spring-forward one.
  - An out-of-range date or time is an Invalid Date (except `24:00`).
- **New `usableTimezone(timeZone)`:** the zone if Intl knows it, else `"UTC"`.
- `zonedTimeToUtc` and friends no longer count an instant's milliseconds as part of its UTC offset.

## 1.1.0 (2026-11-17)

- **`ParsedEvent` gains `timeZone` and `occurrenceAllDay`** (#162). `timeZone` is the TZID DTSTART was written in, `"UTC"` for a UTC time, `null` for a floating time or a date. It's read from the TZID parameter, so a zone with no known definition is still named. `occurrenceAllDay` is true when the RECURRENCE-ID is a date, including for an occurrence of an all-day series moved to a timed slot. `start`, `end` and `occurrenceDate` are unchanged.

## 1.0.0 (2026-10-18)

First stable release. The public contract, and what a minor or patch may change from here, is in [`docs/versioning.md`](../../docs/versioning.md).

- **Breaking: requires Node.js 22.12.0 or newer** (was 20.19.0). Node 20 reached end of life in April 2026, and raising the floor after 1.0 would need a major release (#150).
- **Breaking: the `/ics` types use camelCase fields** (#150), so cal-mcp can return them as they are. `ParsedEvent`, `ParsedTodo`, `ParsedJournal`, `ParsedAlarm`, `EventCreateProps`, `ExceptionOverrides` and `MasterEventUpdates`: `all_day` → `allDay`, `is_recurring` → `isRecurring`, `occurrence_date` → `occurrenceDate`, `recurrence_rule` → `recurrenceRule`, `last_modified` → `lastModified`, `trigger_human` → `triggerHuman`, `percent_complete` → `percentComplete`. `generateEventIcs` reports a bad rule as `Invalid recurrenceRule: …`.
- **`toPimError` classifies by structured fields before text.** It read substrings of the whole message, including server bodies and caller text, so a 500 whose page said "Database connection lost" was a retryable `CONNECTION_FAILED`, and an event titled "Login page redesign" could become `AUTH_FAILED`. Now, in order: codes down the `cause` chain (adding nodemailer `EAUTH` → `AUTH_FAILED`, `EENVELOPE`/`EMESSAGE`/`EPROTOCOL` → `SEND_FAILED`, retryable only for a 4xx reply, and imapflow `ETHROTTLE` → retryable), imapflow's `authenticationFailed` (a wrong IMAP password was `INTERNAL_ERROR` "Command failed") and its `NO`/`BAD` replies (`OPERATION_FAILED`, with the server's text in the message), the HTTP status in tsdav's message prefix (401 → `AUTH_FAILED`, 502/503 → `CONNECTION_FAILED`, 408/504 → `CONNECTION_TIMEOUT`, 429 → retryable, anything else → `OPERATION_FAILED`), then narrow patterns on the library's own words only.

## 0.16.0 (2026-10-18)

- **Recurring instances from a server that expands recurrences report `is_recurring: true`** (#99). Nextcloud/SabreDAV return each instance as a standalone `VEVENT` with a `RECURRENCE-ID` and no `RRULE`; those all came back `is_recurring: false`, so clients never offered `span: "this" | "future"` edits. An instance with a `RECURRENCE-ID` now counts as recurring when it comes from a ranged listing or sits beside its master. An override stored **without** its master (an invitation to one occurrence of someone else's series) stays a one-off, since there is no series to edit there.
- A moved occurrence now reports the series' `is_recurring`, `recurrence_rule` and `rdates` from its master, on every provider, instead of `false` / `null`. An `RDATE`-only master is recurring on the unranged read too.
- All-day `occurrence_date` values are UTC midnight on every host. On the server-expanded path they were host-local midnight (`…T05:00:00Z` on a CDT host).
- **vCard `pref` is kept** (#144). `TypedValue` and `PostalAddress` gain `pref`, parsed from vCard 3 `TYPE=pref` or vCard 4 `PREF=1` and written back as `TYPE=<label>,pref`. Previously every rebuild dropped it, so any contact edit lost the preferred email, phone, address and URL.
- **`toPimError` classifies network failures by their code.** It walks the cause chain for a socket code (undici's `fetch failed` hides it in `cause`), recognises nodemailer's `ECONNECTION` / `ESOCKET` / `EDNS` and imapflow's `NoConnection` / `ETIMEOUT` / `CONNECT_TIMEOUT` and similar, and returns a retryable `ConnectionError` (or `CONNECTION_TIMEOUT`) naming the code, e.g. `fetch failed (EHOSTUNREACH)`. Previously all of these were non-retryable `INTERNAL_ERROR`s. `isRetryableError` now agrees with it.
- Requires Node.js 20.19.0 or newer (`engines` declared).

## 0.15.0 (2026-10-07)

- Streamable HTTP serving next to stdio, on the `./mcp` subpath. `serve(factory, { name })` picks the transport from `PIM_MCP_TRANSPORT` (`stdio`, the default, or `http`) and logs where it started; `serveHttp` binds the endpoint to a Node HTTP server, `createHttpHandler` is the same endpoint as a web-standard `fetch` handler, and `loadTransportConfig` reads `PIM_MCP_HTTP_HOST` (default `127.0.0.1`), `PIM_MCP_HTTP_PORT` (default `3000`) and `PIM_MCP_HTTP_ALLOWED_ORIGINS`, failing with `ConfigurationError` on an unknown transport or a bad port.
- 2026-07-28 requests are served statelessly by the SDK's `createMcpHandler`. 2025-era clients get a **sessionful** transport, one server instance per `Mcp-Session-Id`, closed after 30 minutes idle. The SDK's own legacy fallback is stateless, and that breaks `confirmDestructive`: the client's answer to `elicitation/create` arrives as a separate POST, which a stateless fallback hands to a fresh instance with no record of the question, so the confirmed operation fails.
- The endpoint is `/mcp`; `GET /healthz` answers `ok` for container health checks. A request with an `Origin` header not listed in `PIM_MCP_HTTP_ALLOWED_ORIGINS` is refused with `403`, the DNS-rebinding check the transport spec requires; requests without one are unaffected. There is no authentication — beyond loopback the endpoint belongs behind an OAuth proxy, and `serve` logs a warning when bound anywhere else.

## 0.14.0 (2026-09-14)

- `generateVTimezoneIcs(tzid)` — the bundled `VTIMEZONE` for an IANA zone wrapped in a `VCALENDAR`, the shape CalDAV's `calendar-timezone` property carries; `null` for an unknown zone (cal-mcp #46).

## 0.13.0 (2026-09-14)

- `parseIcsFreeBusy(ics)` and the `FreeBusyPeriod` / `FreeBusyType` types — reads the `FREEBUSY` periods out of a `VFREEBUSY` reply (a CalDAV `free-busy-query` REPORT or an iTIP reply), resolving `start/duration` forms to ends, mapping `FBTYPE` to `busy` / `tentative` / `unavailable` (unknown and x-name types count as busy, per RFC 5545) and dropping `FREE` periods (cal-mcp #48).

## 0.12.1 (2026-09-14)

- `updateMasterEventIcs` moves a series' `EXDATE` and `RDATE` values and its overrides' `RECURRENCE-ID`s by the same delta as `DTSTART` when `start` changes. They were left at the old times, where they matched nothing: moving a series from 10:00 to 11:00 silently resurrected every cancelled occurrence, left every added occurrence pinned at the old slot, and detached every per-occurrence edit (cal-mcp #40). Zoned values shift in wall-clock terms, so exclusions stay at the same local hour across a DST change; `DATE` values shift by whole days.
- `combineIcsComponents` removes an `EXDATE` that names the occurrence an override is being added for, since RFC 5545 §3.8.5.1 excludes the instance outright and the override would otherwise never show. Editing a cancelled occurrence with `update_event span: "this"` now brings it back; only the matching value of a multi-value `EXDATE` is dropped.
- Tests now cover TZID-form, UTC-form and comma-separated multi-value `EXDATE`s through expansion, `addExdateToIcs` idempotency and plain edits.

## 0.12.0 (2026-09-14)

- `splitRecurrenceIcs(ics, occurrenceDate, allDay, newUid)` — splits a recurring series at an occurrence into `before` (the original ended just before it, via `truncateRecurrenceIcs`) and `after` (a copy of the master under `newUid`, starting at the occurrence, with a `COUNT` reduced by the instances already consumed, later `EXDATE`/`RDATE` values kept and earlier ones dropped, `SEQUENCE` reset, and no overrides), plus `droppedOverrides`, the number of overrides at or after the cut that neither half keeps. Returns `null` at or before the first occurrence, and throws when the date is not an occurrence the series generates — a rule instance or an `RDATE` (cal-mcp #38).

## 0.11.0 (2026-09-14)

- `truncateRecurrenceIcs(ics, occurrenceDate, allDay)` — ends a recurring series just before an occurrence: `UNTIL` replaces `COUNT` on the master `RRULE` (one second before for a timed series, the previous day as a `DATE` for an all-day one), and override VEVENTs, `RDATE`s and `EXDATE`s at or after the cut are removed while earlier ones are kept. Returns `null` when the cut is at or before the first occurrence, so a caller can delete the object instead of writing an empty series (cal-mcp #41, and the split half of #38).

## 0.10.1 (2026-09-14)

- `CATEGORIES` is written as one property with one value per category on every ICS write
  path (`generateEventIcs`, `updateMasterEventIcs`, `createExceptionComponent`). The names
  were joined with "," into a single value, which ical.js escaped as `\,`, so two categories
  written by cal-mcp read back as one `"Work,Sync"` category — in cal-mcp and in every
  other client. An empty list still removes the property.
- `createExceptionComponent` no longer drops reminders. An override VEVENT stands alone, so
  the master's `VALARM`s are now copied onto it; an explicit `alarms` override replaces them
  (and `[]` clears them). Before, editing a single occurrence with `update_event` silently
  lost its alarms, and an `alarms` override was ignored.
- `setCategories` and `setAlarms` (`ics/_shared.ts`) are the one place each of those is
  written now, so the three paths cannot drift again.

## 0.10.0 (2026-09-05)

- `Contact` gains `kind` (`"group"` for a contact group, unset for an individual) and
  `members` (member UIDs). `parseVCard` reads RFC 6350 `KIND:group` / `MEMBER:urn:uuid:…`
  and Apple's vCard 3.0 `X-ADDRESSBOOKSERVER-KIND` / `X-ADDRESSBOOKSERVER-MEMBER` forms,
  stripping the `urn:uuid:` prefix and keeping any other URI scheme verbatim. `buildVCard`
  writes the `X-ADDRESSBOOKSERVER-*` form, since the builder emits `VERSION:3.0` and that
  is the form Apple, iCloud and SabreDAV-based servers read. On a group, none of the four
  properties land in `otherProperties`; any other `KIND` (`org`, `location`, an explicit
  `individual`) and any `MEMBER` on a non-group stay raw there, as before (issue #60).
- `isGroup(contact)` — the one place "is this a group" is decided.

## 0.9.1 (2026-09-05)

- `buildVCard` writes the `ORG` line when either `organization` or `orgUnits` is set, with
  an empty first component when only the units are. It was gated on `organization` alone,
  so clearing the company silently dropped the department on the next round trip, and a
  contact created with units but no company lost them on first save.

## 0.9.0 (2026-08-28)

- `checkDavCollectionResponse` and `propstatStatusLines` (`dav.ts`) — shared judging of DAV collection-level responses (MKCALENDAR, extended MKCOL, PROPPATCH, DELETE). Extracted from card-mcp so both DAV servers distrust tsdav's response shapes the same way: `ok` is `!responseBody.error`, and a propstat-level PROPPATCH failure leaves the mapped `status` at the transport's 207, so a refused rename reads as success unless the raw propstat statuses are walked. Resource wording and the not-found error are supplied by the caller, so each server keeps its own vocabulary (issues #43, #44, #45).

## 0.7.0 (2026-07-10)

- RFC 6350 vCard value escaping/unescaping — commas, semicolons, backslashes, and newlines in `N`/`ADR`/`NOTE` fields are now correctly escaped on write and unescaped on read (PR #4, `fix/vcard-escaping`).
- `vcard.ts` preserves `PHOTO`, structured-name parts, `ORG` units, and social-profile fields through parse/serialize round-trips, fixing silent data loss that card-mcp's update path relied on (PR #5, `fix/contact-roundtrip`).
- `updateMasterEventIcs` — targeted master `VEVENT` mutation that preserves `RRULE`, `EXDATE`, and recurrence overrides instead of regenerating the whole ICS on update (PR #7, `fix/cal-master-update`).
- Timezone helpers (`timezone.ts`) resolve preferred-hour boundaries against `PIM_TIMEZONE` instead of the host's local zone (PR #8, `fix/cal-timezones`).
- `splitIcsByUid` — splits a multi-`VEVENT` ICS payload into one object per UID per RFC 4791 (PR #9, `fix/cal-import-and-exceptions`).
- `removeExceptionFromIcs` and ICS component handling now match recurrence overrides via `ical.js`, including TZID-form `RECURRENCE-ID` values (PR #9, `fix/cal-import-and-exceptions`).

Earlier releases: see git tags and docs/superpowers/specs/.
