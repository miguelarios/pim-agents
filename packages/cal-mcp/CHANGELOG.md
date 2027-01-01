# Changelog

## 4.3.0 (2027-01-01)

- **Optional GitHub sign-in over HTTP** (#247, #248), so the server can be put on a public URL. Off by default. See [docs/oauth.md](../../docs/oauth.md).
- **`list_events`, `search_events` and `get_today_events` work on a server that refuses many requests at once** (#241, #249). The refused calendars are read again one at a time, as `get_free_busy` already did.
- **Calendar queries reuse the open connection** (#239, #250) instead of opening a new one each, which saves about two round trips per query to a distant server. A query that finds its connection just closed is sent once more; nothing that writes ever is.
- Requires `@miguelarios/pim-core` 2.4.0.

## 4.2.0 (2026-12-25)

- **`delete_event` says who else hears about it** (#198, #206). Deleting your copy of someone else's invitation usually tells the organizer that you declined, and deleting an event you organized usually sends the other attendees a cancellation. The question now says so before you answer.

The rest is speed. Answers are the same; times are from a test bench.

- **`search_events` has only the matching events expanded** (#234, #235): 0.3 s instead of 7 s over ten calendars.
- **Calendars and accounts are read side by side** (#212, #220). `list_calendars` takes 0.14 s instead of 1.6 s with two accounts, one of them 120 ms away, and `get_free_busy` and `find_free_slots` about a third of the time. At most three calendars are read at once, and one at a time on a server that refuses more.
- **Long listings no longer slow down with every event** (#211, #219, #236, #237). The file that remembers where events are stored is written once per listing instead of once per event, and times are formatted about ten times faster. Listing three months no longer runs out of memory at 256 MB.
- **`import_ics` reads the saved events back together** (#213, #222): 3.0 s instead of 10.1 s for 20 events. They are still written one at a time.
- **Old repeating events no longer slow down every listing** (#229, #233) on servers that return their rule instead of their dates.
- Requires `@miguelarios/pim-core` 2.3.1.

## 4.1.0 (2026-12-21)

- **Deleting a recurring event lets the user choose how much goes** (#198, #204). With an `occurrenceDate`, `delete_event` with span `all` or `future` now asks *Delete which?* with these answers: *Just this one (date)*, *This and all later ones*, *The entire series* and *Cancel*. The span the agent passed is pre-selected. *This and all later ones* is left out when it would be the whole series, or when the series repeats only by RDATE. Span `this` still excludes one occurrence without asking. Span `all` without an occurrence still asks yes/no about the whole series. Requires `@miguelarios/pim-core` 2.3.0.

## 4.0.5 (2026-12-21)

- **`delete_event` names the event, not its UID** (#198, #202). For example: *Delete the whole series "Team sync" (repeats weekly, 10:00 AM–10:30 AM, first on Mon, Mar 2, 2026, organized by Kathy) from Calendar?* The organizer is named only when it is someone else. A missing event now fails before the user is asked. The span=future prompts and `update_event`'s split warning also use the title and a readable time instead of an ISO timestamp.
- **Every confirmation's answer is labelled with its action**: "Delete it?", "Delete the series?", "Share it?". Comes from `@miguelarios/pim-core` 2.2.0, now required.

## 4.0.4 (2026-12-17)

- **Events on a DST change night are no longer an hour off** (#193). An event created or moved to start in the hours before clocks change (Saturday 8 PM to 2 AM in Chicago, twice a year) was saved an hour late in March and an hour early in November. Comes from `@miguelarios/pim-core` 2.1.3.

## 4.0.3 (2026-12-10)

- **Events are no longer an hour off in zones whose rules changed since 2018** (#177). Created and moved events are written with the server's own time-zone data, which every calendar client also uses. A moved event in `Europe/Kyiv` or `EST` now keeps its zone instead of switching to `TZ`. Comes from `@miguelarios/pim-core` 2.1.2.

## 4.0.2 (2026-12-10)

- **Tool output is compact JSON** (#184). The text block of every result drops its indentation, about a third fewer bytes in a large result. The data and `structuredContent` are unchanged. Comes from `@miguelarios/pim-core` 2.1.1.

## 4.0.1 (2026-11-23)

- **A series moved to another day recurs on the new day** (#175). A weekly series whose rule names its weekday (`BYDAY=WE`, which Apple and Google write even for a plain weekly event) moved to Thursday kept recurring on Wednesdays and lost its first occurrence. Now:
  - The weekday moves with the start, keeping the week of the month for rules like "third Wednesday".
  - A day of the month, and a yearly rule's month, move too.
  - Rules the move doesn't make unambiguous are left alone: "every weekday", "last weekday". So is the series' end date.
- **A moved event keeps its own time zone** (#176). A London meeting moved by someone in Chicago used to be re-saved in Chicago time and follow Chicago's DST, so for two weeks in March it sat an hour off in London.
  - **Kept:** UTC, or a zone this server's zone data matches exactly. Outlook's Windows names, custom zones and zones the bundled data gets wrong are written in `TZ`, as before.
  - **Split series:** `span: "future"` starts the new series in the original zone, so its exclusions still match.
  - **UTC aliases** like `Etc/UTC` are written as plain UTC times.
- Requires `@miguelarios/pim-core` 2.1.0.

## 4.0.0 (2026-11-19)

- **Breaking: the time zone comes from `TZ`, and `PIM_TIMEZONE` is no longer read** (#171). `TZ` is the variable every container image takes, so one setting covers a whole stack. Rename `PIM_TIMEZONE=America/Chicago` to `TZ=America/Chicago`. A leftover `PIM_TIMEZONE` is ignored, with a one-time warning on stderr naming the `TZ` to set. An unknown `TZ` falls back to UTC.
- **A recurring series switches cleanly between all-day and timed** (#173). With `allDay: false`, or `span: "future"`, the series used to keep its cancelled days, added days and edited occurrences as dates (and sometimes a day late), with a date `UNTIL`. Cancelled days came back, per-occurrence edits were lost and the series ended early. Each of them now converts with the series, and `UNTIL` keeps the series' last day.
- **`update_event` makes a whole all-day series timed** (#173) when given a timed `start` and `end` with `allDay` left out, for `span: "all"` and the new series of `span: "future"`. 3.0.1 did this only for a one-off event or one occurrence.
- Requires `@miguelarios/pim-core` 2.0.0.

## 3.0.1 (2026-11-18)

- **`update_event` makes an all-day event timed when given a timed start and end** (#168). With `allDay` left out, the event used to stay all-day and both values were cut to dates. A same-day pair (`14:00` to `15:00`) wrote a zero-length all-day event, and the times were lost.
  - **When it switches:** a one-off event, or one occurrence (`span: "this"`), given both a `start` and an `end`, at least one with a time. A plain date beside a time means local midnight, and an end that isn't after the start is rejected.
  - **When it doesn't:** plain dates keep the event all-day, an explicit `allDay` always wins, and a `start` or `end` alone still moves the all-day event and keeps its length.
  - **A whole recurring series** (`span: "all"` / `"future"`) is not switched automatically: its exclusions, overrides and `UNTIL` would need converting too.
- **Moving only an event's start moves its end too** (#167). The end used to stay put, so a 1-hour event moved from Nov 16 to Nov 18 ended on Nov 16, before it started. The length is kept in wall-clock time, and an all-day event keeps at least a day.
- **All-day times are written with one `VALUE=DATE`** (#167). Updates, single-occurrence edits and deletes, and series splits wrote `DTSTART;VALUE=DATE;VALUE=DATE:…`.
- Requires `@miguelarios/pim-core` 1.2.1.

## 3.0.0 (2026-11-17)

- **Breaking: `get_free_busy` answers in `PIM_TIMEZONE`** (#165). Its `start`, `end` and every busy period come back with their offset (`2026-11-16T08:30:00-06:00`) instead of as UTC instants, like every other cal-mcp result since 2.0.0. The instants are unchanged.
- **Time arguments are read in `PIM_TIMEZONE`** (#165). They went through `new Date`, so:

  | Argument | Was read as | Now |
  |---|---|---|
  | Date-only range bound (`list_events`, `search_events`, `get_free_busy`, `find_free_slots`), e.g. `2026-11-16` | UTC midnight (6 PM the day before in Chicago) | Local midnight |
  | Time with no offset (`create_event`, `create_events_batch`, `update_event`, `occurrenceDate`, absolute alarm triggers), e.g. `2026-11-16T08:30:00` | The host's zone, UTC in a container (written as 02:30 in Chicago) | Local wall-clock time |
  | Date-time on an all-day event, e.g. `2026-11-16T00:00:00` in Berlin | Its UTC date (Nov 15) | Its local date |

  Values with `Z` or an offset, and plain dates on all-day events, are used as given, as before.
- **All-day events cover their local day** (#165). `find_free_slots` with `includeAllDayAsBusy`, and computed `get_free_busy`, used to block the UTC day, so 6 PM onwards of an out-of-office day was offered as free in Chicago. Listings and busy time also stop missing an all-day event, including a recurring one, near a range's edges: the server and the parser are asked for a day more on each side, and the results are filtered to the real range by local day.
- Confirmation prompts for `span: "future"` show the occurrence in local time.
- Requires `@miguelarios/pim-core` 1.2.0.

## 2.0.0 (2026-11-17)

- **Breaking: event times come back in `PIM_TIMEZONE`, and all-day events as dates** (#162). Every event result (`list_events`, `get_today_events`, `search_events`, `get_event`, `create_event`, `update_event`, `move_event`, `create_events_batch`, `import_ics`) used to give `start`, `end` and `occurrenceDate` as UTC instants. All-day events were UTC midnight, which reads as the previous evening anywhere west of Greenwich. The values now look like this:

  | Event | Was | Now |
  |---|---|---|
  | Timed, 8:30 Central | `2026-11-16T14:30:00.000Z` | `2026-11-16T08:30:00-06:00` |
  | All-day, Nov 16 | `2026-11-16T00:00:00.000Z` | `2026-11-16` |

  Timed values are the same instant as before, with the offset for that date (DST included), as `find_free_slots` already returned. All-day `end` is still exclusive. `occurrenceDate` follows the series: a date for an all-day series, even for an occurrence moved to a timed slot, and a local time otherwise. Both forms are accepted back as `occurrenceDate` by `get_event`, `update_event` and `delete_event`. If `PIM_TIMEZONE` is not a zone the runtime knows, times are rendered in UTC.
- **New `timeZone` field on every event:** the zone it was written in (`"America/Chicago"`), `"UTC"` for a UTC time, `null` for a floating time or an all-day event. A server that expands recurrences itself (SabreDAV/Nextcloud) rewrites instances to UTC, so those report `"UTC"`.
- Requires `@miguelarios/pim-core` 1.1.0.

## 1.0.0 (2026-10-18)

First stable release. The public contract, and what a minor or patch may change from here, is in [`docs/versioning.md`](../../docs/versioning.md).

- **Breaking: requires Node.js 22.12.0 or newer** (was 20.19.0). Node 20 reached end of life in April 2026, and raising the floor after 1.0 would need a major release (#150).
- **Breaking: errors use pim-core's `ErrorCode` values**, the same vocabulary as card-mcp and email-mcp (#150). The `message` and `retryable` fields are unchanged.

  | Was | Now |
  |---|---|
  | `validation_error` | `VALIDATION_FAILED`, or `INVALID_ICS` when `import_ics` content does not parse or has no events |
  | `not_found` | `CALENDAR_NOT_FOUND` or `EVENT_NOT_FOUND` |
  | `backend_error` | `WRITE_FAILED`, `OPERATION_FAILED`, `CONNECTION_FAILED`, `CONNECTION_TIMEOUT`, `AUTH_FAILED` or `INTERNAL_ERROR` |

- Caller mistakes that reached the server as `backend_error` are now caught first and reported as such: an unparseable or inverted `start`/`end` on `list_events`, `search_events` and `find_free_slots`, an unparseable date on `create_event` / `create_events_batch` (`VALIDATION_FAILED`), and unparseable `import_ics` content (`INVALID_ICS`).
- **`delete_event` with `span: "this"` no longer corrupts the series on an unparseable `occurrenceDate`.** It wrote `EXDATE:NaN-aNNaN…` into the event and reported success; it now fails with `VALIDATION_FAILED` before anything is written, as does `update_event` with `span: "this"`.
- **Breaking: every tool parameter and output field is camelCase**, like card-mcp and email-mcp (#150). Tool names and enum values are unchanged (`list_events`, `span: "this"`, `access: "read-write"`).

  | Was | Now |
  |---|---|
  | `all_day` | `allDay` |
  | `calendar_id` | `calendarId` |
  | `can_be_published` | `canBePublished` |
  | `can_be_shared` | `canBeShared` |
  | `detail_level` | `detailLevel` |
  | `display_name` | `displayName` |
  | `exclude_calendars` | `excludeCalendars` |
  | `ics_content` | `icsContent` |
  | `ignore_tentative` | `ignoreTentative` |
  | `include_all_day_as_busy` | `includeAllDayAsBusy` |
  | `is_recurring` | `isRecurring` |
  | `last_modified` | `lastModified` |
  | `occurrence_date` | `occurrenceDate` |
  | `preferred_end` | `preferredEnd` |
  | `preferred_start` | `preferredStart` |
  | `read_only` | `readOnly` |
  | `recurrence_rule` | `recurrenceRule` |
  | `target_calendar` | `targetCalendar` |
  | `trigger_human` | `triggerHuman` |
  | `unavailable_providers` | `unavailableProviders` |
- A CalDAV read's HTTP error is classified by its status rather than by words in the server's reply: a 500 whose page said "connection" was a retryable `CONNECTION_FAILED` (pim-core).
- Bumped `@miguelarios/pim-core` to `^1.0.0`. cal-mcp needs it: it returns core's renamed `/ics` fields as they are, so with a 0.x core its events would fail validation.

## 0.21.0 (2026-10-18)

- **Calendar sharing** (#47): `get_calendar_sharing` (who a calendar is shared with, at what access, and whether they accepted), `share_calendar` and `unshare_calendar` (both ask for confirmation). Reads CalendarServer sharing (mailbox.org / Open-Xchange, Apple), Nextcloud's ownCloud sharing, or WebDAV resource sharing, and writes in the dialect the server answered with. On Nextcloud the sharee is a principal such as `principals/users/bob`. See `docs/tools/cal-mcp.md`.
- **One unreachable provider no longer fails every all-calendars read** (#127). `list_calendars`, and `list_events` / `search_events` / `get_today_events` without a calendar, return the reachable providers' results plus `unavailable_providers: [{ provider, error }]`. `get_free_busy` and `find_free_slots` across all calendars still fail, now naming the provider, because skipping one would report its busy time as free.
- `list_calendars` works on servers that send a numeric `getctag` (#94).
- Recurring events from Nextcloud report `is_recurring` correctly, and moved occurrences carry the series rule (pim-core 0.16.0, #99).
- An unreachable server is reported as retryable, naming the cause (`fetch failed (EHOSTUNREACH)`).
- Bumped `@miguelarios/pim-core` to `^0.16.0`. Requires Node.js 20.19.0 or newer.

## 0.20.0 (2026-10-07)

- Runs over Streamable HTTP as well as stdio: set `PIM_MCP_TRANSPORT=http` (see the README's "Over Streamable HTTP"). stdio stays the default and is unchanged on the wire.
- The CalDAV service is created once at startup and shared by every server instance, since over HTTP an instance is built per request or per session. A configuration error now stops the process at startup instead of surfacing on the first connection.
- Bumped `@miguelarios/pim-core` dependency to `^0.15.0` for `serve`.
- Documentation: a Docker guide (`docs/docker.md`), including why a container needs `PIM_TIMEZONE`; this README gains an "Over HTTP and in Docker" section and `CAL_MCP_DEBUG`; `docs/tools/cal-mcp.md` was re-checked against the tool definitions (`import_ics` partial failures, alarm `trigger_human`, the `delete_calendar` confirmation).

## 0.19.0 (2026-09-14)

- `list_calendars` reports `description`, `timezone` (the calendar's default IANA zone, from RFC 7809 `calendar-timezone-id` when the server sends it, else the `TZID` inside RFC 4791 `calendar-timezone`) and `order` (Apple `calendar-order`), each `null` where the provider does not say (#46). `read_only` was already there.
- `create_calendar` and `update_calendar` take `timezone` and `order`. The zone is validated as an IANA name and written as a `VTIMEZONE` in `calendar-timezone`; the id form is deliberately not written, since SabreDAV-based servers reject unknown properties and a `PROPPATCH` is all-or-nothing. `order` must be a non-negative integer.
- Bumped `@miguelarios/pim-core` dependency to `^0.14.0` for `generateVTimezoneIcs`.

## 0.18.0 (2026-09-14)

- `get_free_busy` — busy periods across one or more calendars in a range, merged and typed as `busy`, `tentative` or `unavailable`, with no event details (#48). The server's own `free-busy-query` REPORT (RFC 4791 §7.10) is used where it answers one; otherwise the answer is computed from the expanded events, with the same all-day and transparency rules as `find_free_slots`. `sources` reports which path each calendar took.
- `findFreeSlots` and `getFreeBusy` share one event-collection path; `find_free_slots` output is unchanged.
- Bumped `@miguelarios/pim-core` dependency to `^0.13.0` for `parseIcsFreeBusy`.

## 0.17.0 (2026-09-14)

- `update_event` accepts `span: "future"`: changes the given occurrence of a recurring event and every later one (#38). The series is split at that occurrence — the existing object is ended just before it, keeping earlier occurrences and their overrides, and a new object with a new UID carries the remaining pattern with the changes applied. The result is the new series' event, so callers pick up the UID to use from now on. A `COUNT` is reduced by the occurrences already spent, `EXDATE`/`RDATE` values are divided between the halves, and a cut at the first occurrence edits the whole series in place. Per-occurrence overrides on or after the cut are discarded, and only then is the user asked to confirm. `occurrence_date` must be an occurrence the series generates, otherwise `validation_error`. The new object is written before the old one is cut, so a mid-way failure can only leave a visible duplicate tail, never missing occurrences.
- Bumped `@miguelarios/pim-core` dependency to `^0.12.0` for `splitRecurrenceIcs`.

## 0.16.0 (2026-09-14)

- `delete_event` accepts `span: "future"`: deletes the given occurrence of a recurring event and every later one, keeping earlier occurrences and their overrides (#41). The master `RRULE` gets `UNTIL` set to just before the occurrence (replacing any `COUNT`), and overrides, `RDATE`s and `EXDATE`s past the cut are dropped. Cutting at the first occurrence deletes the object outright rather than leaving an empty series. Gated on confirmation like a full delete, since the removed occurrences cannot be recovered.
- Bumped `@miguelarios/pim-core` dependency to `^0.11.0` for `truncateRecurrenceIcs`.

## 0.15.0 (2026-09-14)

- `get_event` takes an optional `occurrence_date` and returns that one occurrence of a recurring event instead of the master series (#39). A modified occurrence (an override `VEVENT` with a matching `RECURRENCE-ID`) comes back with its own time and fields, exactly as `list_events` expands it; an ordinary occurrence comes back at its own slot with the master's fields. Passing it on a non-recurring event is a `validation_error`, and a date the rule never generates is `not_found`, so a stale `occurrence_date` cannot silently hand back the master.

## 0.14.0 (2026-09-14)

- `list_events`, `get_today_events` and `search_events` take a `calendars` array, so a query can be limited to a chosen set of calendars instead of one or all of them (#49). The existing single `calendar` still works; when both are given the sets are unioned, so a caller gets exactly the calendars it named. The named calendars are queried in parallel without a `list_calendars` round trip, and an unknown ID is reported as `not_found` rather than silently skipped.

## 0.13.0 (2026-08-28)

- `create_calendar` — create a calendar collection with `MKCALENDAR` (RFC 4791 §5.3.1). Display name, description, and colour ride in the one atomic request, so a refused property cannot leave a half-configured calendar behind. On multi-provider setups `provider` names the account to create on; it defaults only when a single account is configured, and is refused with the list of provider IDs otherwise rather than guessed (#43).
- `update_calendar` — change a calendar's display name, colour, and/or description via `PROPPATCH` (#44). Renaming changes the calendar's ID, since `calendar_id` is `provider/DisplayName`: the new ID comes back in the result, and the persistent UID→URL cache is rekeyed onto it instead of being stranded under a name nothing looks up again.
- `delete_calendar` — delete a calendar and every event in it, gated on `confirmDestructive` like `delete_event`. The calendar is resolved and its objects counted before the prompt is built, so the confirmation names what is about to be destroyed ("...and all 214 events in it") rather than echoing back the caller's own string (#45).
- Duplicate display names are refused per provider, on create and on rename. The display name is half of every `calendar_id` and `findCalendar` resolves each event operation by exact match, so a second "Work" on one provider would make `mailbox/Work` ambiguous on every subsequent call.
- Calendar colours are read and written as Apple's `calendar-color`, the same property `list_calendars` already reports, and validated as `#RRGGBB` or `#RRGGBBAA`.
- Bumped `@miguelarios/pim-core` dependency to `^0.9.0` for the shared DAV collection response checking.

## 0.11.0 (2026-07-10)

- `update_event` now mutates the master `VEVENT` in place instead of regenerating the ICS body — `RRULE`, recurrence overrides, and attendee `PARTSTAT` no longer get destroyed by a plain title/time update (PR #7, `fix/cal-master-update`).
- `get_today_events` and `find_free_slots` preferred-hour boundaries now respect `PIM_TIMEZONE` instead of the host's local timezone (PR #8, `fix/cal-timezones`).
- `import_ics` splits multi-UID ICS files into one calendar object per UID, per RFC 4791, instead of writing a single malformed object (PR #9, `fix/cal-import-and-exceptions`).
- Removing a recurrence override now matches occurrences via `ical.js`, including TZID-form `RECURRENCE-ID` values, instead of a brittle string match (PR #9, `fix/cal-import-and-exceptions`).
- Server declared version 0.3.0 while shipping 0.10.0's feature set; the MCP `Server` constructor now reads its version from `package.json` at runtime so it can't drift again (PR #3, `chore/hygiene-sweep`).
- `delete_event` now declares `destructiveHint: true` and read-only tools declare `readOnlyHint: true` (PR #12, `fix/email-security`, tool-annotations sweep).
- Regenerated the package README from the current tool source; dropped the stale, unused `cal-mcp-tools.json` snapshot (PR #3, `chore/hygiene-sweep`).
- Bumped `@miguelarios/pim-core` dependency to `^0.7.0`.

Earlier releases: see git tags and docs/superpowers/specs/.
