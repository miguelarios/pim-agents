import { randomUUID } from "node:crypto";
import {
  ConnectionError,
  ErrorCode,
  formatInTimezone,
  getLocalDateParts,
  getTimezone,
  parseInTimezone,
  usableTimezone,
  zonedTimeToUtc,
} from "@miguelarios/pim-core";
import {
  type ExceptionOverrides,
  IcsGenerateError,
  IcsParseError,
  type MasterEventUpdates,
  addExdateToIcs,
  combineIcsComponents,
  createExceptionComponent,
  formatTriggerHuman,
  generateEventIcs,
  isWritableTimezone,
  removeExceptionFromIcs,
  splitIcsByUid,
  splitRecurrenceIcs,
  truncateRecurrenceIcs,
  updateMasterEventIcs,
} from "@miguelarios/pim-core/ics";
import {
  type CallToolResult,
  type ToolDef,
  type ToolResult,
  chooseDestructive,
  confirmDestructive,
  fail,
  structured,
  toolError,
} from "@miguelarios/pim-core/mcp";
import {
  calendarName,
  deleteNotice,
  deleteTitle,
  describeEvent,
  friendlyInstant,
  isInvitation,
  quotedTitle,
} from "../eventLabel.js";
import { allDayDate, isDateOnly } from "../localDate.js";
import type { IcsCalendarBackend } from "../providers/CalendarBackend.js";
import type { EventFull, EventSummary, UnavailableProvider } from "../providers/types.js";
import { drainDebugTimings } from "../services/CalDavService.js";
import {
  batchCreateSchema,
  calendarListSchema,
  deleteResultSchema,
  eventListSchema,
  freeBusySchema,
  freeSlotsSchema,
  importResultSchema,
  singleEventSchema,
} from "./calendarSchemas.js";
import { presentPayload } from "./presentEvent.js";
import { withZonedArgs } from "./zonedArgs.js";

type Attendee = { email: string };
type Alarm = { type: "relative" | "absolute"; trigger: number | string };
type DetailLevel = "summary" | "full";
type Span = "this" | "all" | "future";

interface EventInput {
  title: string;
  start: string;
  end: string;
  allDay?: boolean;
  location?: string;
  description?: string;
  attendees?: Attendee[];
  alarms?: Alarm[];
  categories?: string[];
  recurrenceRule?: string;
  availability?: "busy" | "free";
}

/**
 * The `update_event` fields that are forwarded verbatim to the ICS layer on
 * both branches. Typed against `ExceptionOverrides` and `MasterEventUpdates`
 * below, so a field renamed in pim-core fails this build instead of silently
 * dropping out of the copy.
 */
const UPDATABLE_FIELDS = [
  "title",
  "start",
  "end",
  "allDay",
  "location",
  "description",
  "attendees",
  "alarms",
  "categories",
  "availability",
] as const;
type UpdatableField = (typeof UPDATABLE_FIELDS)[number];

/** The `update_event` arguments as the ICS layer sees them. */
type UpdateFields = Pick<ExceptionOverrides, UpdatableField> &
  Pick<MasterEventUpdates, UpdatableField>;

/** Copies one key from `source` to `target` when it was actually given. */
function copyDefined<T, K extends keyof T>(target: T, source: Pick<T, K>, key: K): void {
  const value = source[key];
  if (value !== undefined) target[key] = value;
}

/** The two ways a read tool names its calendars: one, or several. */
interface CalendarSelection {
  calendar?: string;
  calendars?: string[];
}

/**
 * Resolves a read tool's calendar selection to the IDs to query. `calendar`
 * and `calendars` are unioned rather than one overriding the other, so a
 * caller that sets both gets exactly the calendars it named. Empty means all.
 */
function selectedCalendars(args: CalendarSelection): string[] {
  const ids = [...(args.calendars ?? []), ...(args.calendar ? [args.calendar] : [])];
  return [...new Set(ids)];
}

/** Spread into a listing result: the providers it skipped, when there were any. */
function unavailableField(unavailable: UnavailableProvider[]) {
  return unavailable.length > 0 ? { unavailableProviders: unavailable } : {};
}

/**
 * Events in [start, end) on the selected calendars, or on every reachable
 * calendar when none is selected. An unreachable provider is skipped and
 * reported only in that second case: a calendar the caller named explicitly
 * still fails the call if it cannot be read.
 */
async function fetchEvents(
  service: IcsCalendarBackend,
  selection: CalendarSelection,
  start: string,
  end: string,
  detailLevel: string,
): Promise<{ events: Array<EventSummary | EventFull>; unavailable: UnavailableProvider[] }> {
  const full = detailLevel === "full";
  let calendarIds = selectedCalendars(selection);
  let unavailable: UnavailableProvider[] = [];
  if (calendarIds.length === 0) {
    const reachable = await service.listReachableCalendars();
    calendarIds = reachable.calendars.map((cal) => cal.calendarId);
    unavailable = reachable.unavailable;
  }
  const results = await Promise.all(
    calendarIds.map((id) =>
      full ? service.listEventsFull(id, start, end) : service.listEvents(id, start, end),
    ),
  );
  return { events: results.flat(), unavailable };
}

/**
 * Timing diagnostics ride in the result's `_meta` rather than inside the
 * payload, so they never have to be modelled in `outputSchema`.
 */
function debugMeta(): Pick<CallToolResult, "_meta"> | undefined {
  if (process.env.CAL_MCP_DEBUG !== "1") return undefined;
  const timings = drainDebugTimings();
  if (timings.length === 0) return undefined;
  return { _meta: { "com.miguelarios.cal-mcp/debug": { timings } } };
}

/**
 * Every successful result goes out through here, so this is where event times
 * are rendered for the caller (see `presentEvent`); handlers keep working in
 * UTC instants.
 */
function ok<T>(payload: T): CallToolResult {
  return { ...structured(presentPayload(payload, getTimezone())), ...debugMeta() };
}

function calFail(code: ErrorCode, message: string, retryable = false): CallToolResult {
  return { ...fail(code, message, retryable), ...debugMeta() };
}

/**
 * An `occurrenceDate` as the series names its slots: the local date for an
 * all-day series (see `allDayDate`), the instant otherwise.
 */
function seriesOccurrence(occurrenceDate: string, seriesAllDay: boolean): string {
  return seriesAllDay ? allDayDate(occurrenceDate, getTimezone()) : occurrenceDate;
}

/** A `VALIDATION_FAILED` result unless `start` and `end` parse and `start` comes first. */
function checkRange(start: string, end: string): CallToolResult | undefined {
  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || startMs >= endMs) {
    return calFail(
      ErrorCode.VALIDATION_FAILED,
      "start and end must be ISO 8601 with start before end",
    );
  }
  return undefined;
}

/**
 * A `VALIDATION_FAILED` result unless `occurrenceDate` parses. Checked before
 * anything is written: an unparseable date reaches the ICS helpers as `NaN`,
 * and `addExdateToIcs` would store `EXDATE:NaN-aNNaN…` on the server.
 */
function checkOccurrenceDate(occurrenceDate: string): CallToolResult | undefined {
  if (Number.isNaN(new Date(occurrenceDate).getTime())) {
    return calFail(
      ErrorCode.VALIDATION_FAILED,
      `Invalid occurrenceDate "${occurrenceDate}" — use an ISO 8601 date-time`,
    );
  }
  return undefined;
}

/**
 * Reports a thrown error with its pim-core `ErrorCode` (`CALENDAR_NOT_FOUND`,
 * `VALIDATION_FAILED`, `CONNECTION_FAILED`, …), the same vocabulary card-mcp
 * and email-mcp return.
 */
function mapError(err: unknown): CallToolResult {
  return { ...toolError(err), ...debugMeta() };
}

/**
 * Widens an attendee from the tool's input shape (`{ email }`) to the shape a
 * read returns. `generateEventIcs` writes a bare `ATTENDEE:mailto:…` with no
 * CN/PARTSTAT/ROLE/CUTYPE, so re-reading it yields nulls and the RFC 5545
 * §3.2.3 default CUTYPE of INDIVIDUAL — which the parser maps to "person".
 */
function toResponseAttendee(attendee: Attendee) {
  return {
    email: attendee.email,
    name: null,
    status: null,
    role: null,
    type: "person",
  };
}

/** Widens an alarm from the tool's input shape by rendering `triggerHuman`. */
function toResponseAlarm(alarm: Alarm) {
  return {
    ...alarm,
    triggerHuman:
      alarm.type === "absolute"
        ? new Date(alarm.trigger).toISOString()
        : formatTriggerHuman(Number(alarm.trigger)),
  };
}

/** Runs a handler body, converting anything thrown into this server's error shape. */
async function run(body: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await body();
  } catch (err) {
    return mapError(err);
  }
}

const CALENDAR_PROP = {
  type: "string",
  description: "Provider-prefixed calendar ID",
} as const;

/** Multi-calendar selector shared by the read tools (#49). */
const CALENDARS_PROP = (verb: "query" | "search") =>
  ({
    type: "array",
    items: { type: "string", description: "Provider-prefixed calendar ID" },
    description: `Provider-prefixed calendar IDs to ${verb} (e.g., ["mailbox/Work", "mailbox/Team"]). Combined with 'calendar' if both are given. If neither is given, ${verb === "query" ? "queries" : "searches"} all calendars.`,
  }) as const;

const DETAIL_LEVEL_PROP = {
  type: "string",
  enum: ["summary", "full"],
  description: "Response verbosity (default: summary)",
} as const;

const ATTENDEES_PROP = (description: string) =>
  ({
    type: "array",
    items: {
      type: "object",
      properties: {
        email: {
          type: "string",
          description:
            "Attendee email address. Display name is resolved server-side from the invitee's address book.",
        },
      },
      required: ["email"],
    },
    description,
  }) as const;

const ALARMS_PROP = {
  type: "array",
  items: {
    type: "object",
    properties: {
      type: { type: "string", enum: ["relative", "absolute"], description: "Alarm type" },
      trigger: {
        type: ["string", "number"],
        description:
          "Seconds offset (negative=before event) for relative, or ISO 8601 datetime for absolute",
      },
    },
    required: ["type", "trigger"],
  },
  description: "Event reminders/alarms",
} as const;

const CATEGORIES_PROP = {
  type: "array",
  items: { type: "string", description: "Category / tag name" },
  description: "Event categories/tags",
} as const;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/**
 * Writes import_ics has in flight at once. Providers' rate limits are not
 * known, so this is kept low; most of the time saved is saved by here.
 */
const IMPORT_WRITES = 4;

const UNANSWERED =
  "If the write had already been sent, the event may be stored; importing it again does not add it twice.";

const TOOLS: ReadonlyArray<ToolDef<IcsCalendarBackend>> = [
  {
    name: "list_calendars",
    title: "List Calendars",
    description:
      "List all calendars across all configured CalDAV providers. Returns provider-prefixed IDs (e.g., mailbox/work).",
    annotations: READ_ONLY,
    inputSchema: { type: "object", properties: {} },
    outputSchema: calendarListSchema,
    handler: (_args: Record<string, never>, service) =>
      run(async () => {
        const { calendars, unavailable } = await service.listReachableCalendars();
        return ok({ calendars, ...unavailableField(unavailable) });
      }),
  },
  {
    name: "list_events",
    title: "List Events",
    description:
      "Query events in a date range. Recurring events are expanded into individual instances.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        calendar: {
          type: "string",
          description:
            "Provider-prefixed calendar ID (e.g., mailbox/Work). If omitted, queries all calendars.",
        },
        calendars: CALENDARS_PROP("query"),
        start: {
          type: "string",
          description:
            "Start of date range (ISO 8601). A date means midnight, and a time with no offset is read, in the configured time zone.",
        },
        end: {
          type: "string",
          description:
            "End of date range (ISO 8601, exclusive). A date means midnight, and a time with no offset is read, in the configured time zone.",
        },
        detailLevel: DETAIL_LEVEL_PROP,
      },
      required: ["start", "end"],
    },
    outputSchema: eventListSchema,
    handler: (
      args: CalendarSelection & { start: string; end: string; detailLevel?: DetailLevel },
      service,
    ) =>
      run(async () => {
        const invalid = checkRange(args.start, args.end);
        if (invalid) return invalid;
        const { events, unavailable } = await fetchEvents(
          service,
          args,
          args.start,
          args.end,
          args.detailLevel ?? "summary",
        );
        return ok({ events, ...unavailableField(unavailable) });
      }),
  },
  {
    name: "get_today_events",
    title: "Get Today's Events",
    description: "Get all events for today. Convenience wrapper over list_events.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        calendar: {
          type: "string",
          description: "Provider-prefixed calendar ID. If omitted, queries all calendars.",
        },
        calendars: CALENDARS_PROP("query"),
        detailLevel: DETAIL_LEVEL_PROP,
      },
    },
    outputSchema: eventListSchema,
    handler: (args: CalendarSelection & { detailLevel?: DetailLevel }, service) =>
      run(async () => {
        const tz = getTimezone();
        const { year, month, day } = getLocalDateParts(new Date(), tz);
        const todayStart = zonedTimeToUtc(year, month, day, 0, 0, tz).toISOString();
        const todayEnd = zonedTimeToUtc(year, month, day + 1, 0, 0, tz).toISOString();
        const { events, unavailable } = await fetchEvents(
          service,
          args,
          todayStart,
          todayEnd,
          args.detailLevel ?? "summary",
        );
        return ok({ events, ...unavailableField(unavailable) });
      }),
  },
  {
    name: "search_events",
    title: "Search Events",
    description: "Keyword search across event title, description, and location.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search term" },
        calendar: {
          type: "string",
          description: "Provider-prefixed calendar ID. If omitted, searches all calendars.",
        },
        calendars: CALENDARS_PROP("search"),
        start: {
          type: "string",
          description:
            "Range start (ISO 8601). Defaults to 90 days ago. A date means midnight, and a time with no offset is read, in the configured time zone.",
        },
        end: {
          type: "string",
          description:
            "Range end (ISO 8601). Defaults to 90 days ahead. A date means midnight, and a time with no offset is read, in the configured time zone.",
        },
        detailLevel: DETAIL_LEVEL_PROP,
      },
      required: ["query"],
    },
    outputSchema: eventListSchema,
    handler: (
      args: CalendarSelection & {
        query: string;
        start?: string;
        end?: string;
        detailLevel?: DetailLevel;
      },
      service,
    ) =>
      run(async () => {
        const query = args.query.toLowerCase();
        const detailLevel = args.detailLevel ?? "summary";
        const now = new Date();
        const start = args.start ?? new Date(now.getTime() - 90 * 86400000).toISOString();
        const end = args.end ?? new Date(now.getTime() + 90 * 86400000).toISOString();
        const invalid = checkRange(start, end);
        if (invalid) return invalid;

        const { events, unavailable } = await fetchEvents(service, args, start, end, detailLevel);
        const matched = events.filter((e) => {
          const title = e.title?.toLowerCase() ?? "";
          const location = e.location?.toLowerCase() ?? "";
          const description =
            detailLevel === "full" ? ((e as EventFull).description?.toLowerCase() ?? "") : "";
          return title.includes(query) || location.includes(query) || description.includes(query);
        });
        return ok({ events: matched, ...unavailableField(unavailable) });
      }),
  },
  {
    name: "get_event",
    title: "Get Event",
    description:
      "Get full details of a single event by calendar and UID. For a recurring event, pass occurrenceDate to get one occurrence as it will actually happen — including any changes made to just that occurrence — instead of the master series.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        calendar: CALENDAR_PROP,
        uid: { type: "string", description: "Event UID" },
        occurrenceDate: {
          type: "string",
          description:
            "One occurrence of a recurring event, as the occurrenceDate list_events returned for it (an ISO 8601 date-time, or a date for an all-day series). Returns that occurrence (with any per-occurrence overrides applied) rather than the master series. Omit to get the master.",
        },
      },
      required: ["calendar", "uid"],
    },
    outputSchema: singleEventSchema,
    handler: (args: { calendar: string; uid: string; occurrenceDate?: string }, service) =>
      run(async () =>
        ok({ event: await service.getEvent(args.calendar, args.uid, args.occurrenceDate) }),
      ),
  },
  {
    name: "create_event",
    title: "Create Event",
    description: "Create a new calendar event.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        calendar: CALENDAR_PROP,
        title: { type: "string", description: "Event title" },
        start: {
          type: "string",
          description:
            "Start time (ISO 8601). A time with no offset is wall-clock time in the configured time zone; for an all-day event pass a date (YYYY-MM-DD).",
        },
        end: {
          type: "string",
          description:
            "End time (ISO 8601). A time with no offset is wall-clock time in the configured time zone; for an all-day event pass a date (YYYY-MM-DD).",
        },
        allDay: { type: "boolean", description: "All-day event flag (default: false)" },
        location: { type: "string", description: "Event location" },
        description: { type: "string", description: "Event description" },
        attendees: ATTENDEES_PROP("List of attendee email addresses to invite."),
        alarms: ALARMS_PROP,
        categories: CATEGORIES_PROP,
        recurrenceRule: {
          type: "string",
          description:
            "RFC 5545 RRULE string for a recurring event (e.g., 'FREQ=WEEKLY;BYDAY=MO,WE,FR' or 'FREQ=MONTHLY;BYDAY=+3FR;COUNT=12'). Accepted with or without the 'RRULE:' prefix. FREQ is required.",
        },
        availability: {
          type: "string",
          enum: ["busy", "free"],
          description:
            "Free/busy transparency. 'busy' (default) blocks the time (TRANSP:OPAQUE); 'free' marks the time as available (TRANSP:TRANSPARENT).",
        },
      },
      required: ["calendar", "title", "start", "end"],
    },
    outputSchema: singleEventSchema,
    handler: (args: EventInput & { calendar: string }, service) =>
      run(async () => {
        try {
          // Populate ORGANIZER whenever attendees are present — CalDAV servers
          // (SOGo/mailbox.org) reject ATTENDEE-without-ORGANIZER PUTs with 412.
          const organizer =
            args.attendees && args.attendees.length > 0
              ? { email: service.getAccountEmail(args.calendar) }
              : undefined;
          const icsString = generateEventIcs({
            title: args.title,
            start: args.start,
            end: args.end,
            allDay: args.allDay ?? false,
            location: args.location,
            description: args.description,
            attendees: args.attendees,
            alarms: args.alarms,
            categories: args.categories,
            recurrenceRule: args.recurrenceRule,
            organizer,
            availability: args.availability,
            timezone: getTimezone(),
          });
          const uidMatch = icsString.match(/UID:(.+)/);
          const uid = uidMatch ? uidMatch[1].trim() : crypto.randomUUID();
          return ok({ event: await service.createEvent(args.calendar, icsString, uid) });
        } catch (err) {
          if (err instanceof IcsGenerateError) {
            return calFail(ErrorCode.VALIDATION_FAILED, err.message);
          }
          throw err;
        }
      }),
  },
  {
    name: "update_event",
    title: "Update Event",
    description:
      "Update an existing event. Only provided fields are changed. On a recurring event, span picks the scope: 'this' changes one occurrence, 'future' changes that occurrence and every later one (the series is split there; the returned event carries the new series' UID, and the user is asked to confirm if per-occurrence changes after that date would be discarded), 'all' changes the whole series.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        calendar: CALENDAR_PROP,
        uid: { type: "string", description: "Event UID to update" },
        title: { type: "string", description: "New event title" },
        start: {
          type: "string",
          description:
            "New start time (ISO 8601). A time with no offset is wall-clock time in the configured time zone; for an all-day event pass a date (YYYY-MM-DD).",
        },
        end: {
          type: "string",
          description:
            "New end time (ISO 8601). A time with no offset is wall-clock time in the configured time zone; for an all-day event pass a date (YYYY-MM-DD).",
        },
        allDay: {
          type: "boolean",
          description:
            "All-day event flag. If omitted, the event keeps its current kind, except that giving an all-day event both a start and an end with a time makes it timed (for the span chosen).",
        },
        location: { type: "string", description: "New location" },
        description: { type: "string", description: "New description" },
        attendees: ATTENDEES_PROP("New attendee list (replaces existing)."),
        alarms: ALARMS_PROP,
        categories: CATEGORIES_PROP,
        occurrenceDate: {
          type: "string",
          description:
            "ISO 8601 date of the specific occurrence to modify. Required when span is 'this' or 'future' on a recurring event. Get this value from list_events results.",
        },
        span: {
          type: "string",
          enum: ["this", "all", "future"],
          description:
            "'this' modifies only this occurrence, 'future' modifies this occurrence and every later one, 'all' modifies the entire series. Default: this.",
        },
        availability: {
          type: "string",
          enum: ["busy", "free"],
          description:
            "Free/busy transparency. 'busy' blocks the time (TRANSP:OPAQUE); 'free' marks the time as available (TRANSP:TRANSPARENT). If omitted, existing value is preserved.",
        },
      },
      required: ["calendar", "uid"],
    },
    outputSchema: singleEventSchema,
    handler: (
      input: UpdateFields & {
        calendar: string;
        uid: string;
        occurrenceDate?: string;
        span?: Span;
      },
      service,
      ctx,
    ) =>
      run(async () => {
        const span = input.span ?? "this";
        const { event: existing } = await service.getEventWithMeta(input.calendar, input.uid);
        // A new start *and* end with a time, given to an all-day event with
        // allDay left out, mean the event is now timed. It used to stay all-day,
        // both values cut to dates, which wrote a zero-length all-day event
        // when they fell on one day. A start or end alone still moves the
        // all-day event, keeping its length, as before. Plain dates keep it
        // all-day, and an explicit allDay always wins. For a whole series
        // (span "all" or "future"), updateMasterEventIcs converts its
        // EXDATE/RDATE/RECURRENCE-ID slots and RRULE UNTIL along with DTSTART.
        const timed = (v: string | undefined) => typeof v === "string" && !isDateOnly(v);
        const becomesTimed =
          input.allDay === undefined &&
          existing.allDay &&
          input.start !== undefined &&
          input.end !== undefined &&
          (timed(input.start) || timed(input.end));
        const allDay = becomesTimed ? false : (input.allDay ?? existing.allDay);
        // An all-day result takes the local date of whatever start/end says;
        // only here is it known whether the event is (or stays) all-day.
        const tz = getTimezone();
        // A plain date beside a time is midnight in TZ, not UTC
        // midnight (the evening before, west of Greenwich).
        const instant = (v: string) => (isDateOnly(v) ? parseInTimezone(v, tz).toISOString() : v);
        const timedTimes = becomesTimed
          ? { start: instant(input.start as string), end: instant(input.end as string) }
          : null;
        if (timedTimes && !(Date.parse(timedTimes.start) < Date.parse(timedTimes.end))) {
          return calFail(ErrorCode.VALIDATION_FAILED, "end must be after start");
        }
        const args = timedTimes
          ? { ...input, ...timedTimes, allDay: false }
          : allDay
            ? {
                ...input,
                ...(input.start !== undefined ? { start: allDayDate(input.start, tz) } : {}),
                ...(input.end !== undefined ? { end: allDayDate(input.end, tz) } : {}),
              }
            : input;

        // span="this" on a recurring event: create exception VEVENT
        if (existing.isRecurring && span === "this") {
          if (!args.occurrenceDate) {
            return calFail(
              ErrorCode.VALIDATION_FAILED,
              "occurrenceDate is required when span is 'this' on a recurring event",
            );
          }
          const occurrenceDate = seriesOccurrence(args.occurrenceDate, existing.allDay);
          const invalidDate = checkOccurrenceDate(occurrenceDate);
          if (invalidDate) return invalidDate;
          const rawObj = await service.fetchRawCalendarObject(args.calendar, args.uid);

          const overrides: ExceptionOverrides = {};
          for (const field of UPDATABLE_FIELDS) copyDefined(overrides, args, field);

          // If the effective event will have attendees but no organizer yet,
          // inject one so the CalDAV PUT satisfies server scheduling preconditions.
          const effectiveAttendees = overrides.attendees ?? existing.attendees;
          if (effectiveAttendees && effectiveAttendees.length > 0 && !existing.organizer) {
            overrides.organizer = { email: service.getAccountEmail(args.calendar) };
          }

          const exceptionVevent = createExceptionComponent(
            rawObj.data,
            "vevent",
            occurrenceDate,
            overrides,
            existing.allDay,
          );
          const combinedIcs = combineIcsComponents(rawObj.data, exceptionVevent);

          await service.updateEvent(args.calendar, args.uid, combinedIcs, {
            url: rawObj.url,
            etag: rawObj.etag,
          });

          // Build response from overrides + existing. Unlike every other write
          // path, this one does not re-read the event afterwards, so anything
          // taken from `overrides` is in the tool's *input* shape and has to be
          // widened to the shape a read would return — otherwise the result
          // fails validation against this tool's own outputSchema.
          const occDuration = new Date(existing.end).getTime() - new Date(existing.start).getTime();
          return ok({
            event: {
              ...existing,
              title: overrides.title ?? existing.title,
              start: overrides.start ?? occurrenceDate,
              end:
                overrides.end ??
                new Date(new Date(occurrenceDate).getTime() + occDuration).toISOString(),
              allDay: overrides.allDay ?? existing.allDay,
              // createExceptionComponent writes the override's DTSTART in UTC,
              // or as a date when it is all-day: report what a re-read would.
              timeZone: (overrides.allDay ?? existing.allDay) ? null : "UTC",
              location: overrides.location ?? existing.location,
              description: overrides.description ?? existing.description,
              attendees: overrides.attendees
                ? overrides.attendees.map(toResponseAttendee)
                : existing.attendees,
              alarms: overrides.alarms ? overrides.alarms.map(toResponseAlarm) : existing.alarms,
              organizer: overrides.organizer
                ? { name: overrides.organizer.name ?? null, email: overrides.organizer.email }
                : existing.organizer,
              categories: overrides.categories ?? existing.categories,
              occurrenceDate: occurrenceDate,
              recurrenceRule: null,
            },
          });
        }

        const rawObj = await service.fetchRawCalendarObject(args.calendar, args.uid);

        // An event keeps the zone it was written in: a London meeting moved by
        // someone in Chicago is still a London meeting, and has to follow
        // London's DST, not Chicago's. The input is already an instant (read in
        // TZ by zonedArgs), so only where it's written changes.
        //
        // Only a zone the event can be written in and read back the same is
        // kept: UTC, or an IANA zone the runtime knows (isWritableTimezone).
        // Outlook's Windows names, other spellings, custom or unknown zones,
        // and zones whose embedded definition disagrees with the runtime's,
        // like an event with no zone (floating, or all-day becoming timed),
        // are written in TZ, as before.
        const ownZone = existing.timeZone;
        const keepsOwnZone = ownZone !== null && isWritableTimezone(ownZone, rawObj.data);
        const updates: MasterEventUpdates = keepsOwnZone ? {} : { timezone: getTimezone() };
        for (const field of UPDATABLE_FIELDS) copyDefined(updates, args, field);

        // Inject ORGANIZER only when the event will have attendees but has none
        // (CalDAV scheduling servers reject ATTENDEE-without-ORGANIZER, RFC 6638).
        const effectiveAttendees = updates.attendees ?? existing.attendees;
        if (effectiveAttendees && effectiveAttendees.length > 0 && !existing.organizer) {
          updates.organizer = { email: service.getAccountEmail(args.calendar) };
        }

        // span="future" on a recurring event: split the series at the
        // occurrence. The old object is ended just before it and a new object
        // (new UID) carries the remaining pattern with the changes applied.
        // A cut at the first occurrence has nothing to keep behind it, so it
        // falls through to the whole-series edit below (#38).
        if (existing.isRecurring && span === "future") {
          if (!args.occurrenceDate) {
            return calFail(
              ErrorCode.VALIDATION_FAILED,
              "occurrenceDate is required when span is 'future' on a recurring event",
            );
          }
          const occurrenceDate = seriesOccurrence(args.occurrenceDate, existing.allDay);
          const invalidDate = checkOccurrenceDate(occurrenceDate);
          if (invalidDate) return invalidDate;
          const newUid = `${randomUUID()}@pim-core`;
          let split: ReturnType<typeof splitRecurrenceIcs>;
          try {
            split = splitRecurrenceIcs(rawObj.data, occurrenceDate, existing.allDay, newUid);
          } catch (err) {
            if (err instanceof Error && err.message.startsWith("No occurrence at")) {
              return calFail(ErrorCode.VALIDATION_FAILED, err.message);
            }
            throw err;
          }
          if (split !== null) {
            // Per-occurrence edits at or after the cut do not survive the
            // split. That is the one thing this update can lose, so it is the
            // one case that asks first; a series without them is rewritten
            // without a prompt, like any other update.
            if (split.droppedOverrides > 0) {
              const gate = confirmDestructive(
                ctx,
                "confirm_update_event",
                `Changing ${quotedTitle(existing)} from ${friendlyInstant(occurrenceDate, getTimezone())} onward discards ${split.droppedOverrides} per-occurrence ${split.droppedOverrides === 1 ? "change" : "changes"} made on or after that date. Continue?`,
                { title: "Continue?" },
              );
              if (gate.status === "interrupt") return gate.result;
            }
            // A moved start without a new end keeps the series' duration,
            // rather than pinning the end to the old slot.
            if (updates.start !== undefined && updates.end === undefined) {
              const durationMs =
                new Date(existing.end).getTime() - new Date(existing.start).getTime();
              updates.end = new Date(new Date(updates.start).getTime() + durationMs).toISOString();
            }
            const tailIcs = updateMasterEventIcs(split.after, updates);
            // The new series is written first: if it fails nothing has changed,
            // and if ending the old one then fails, the worst case is a visible
            // duplicate tail rather than occurrences that vanished.
            const created = await service.createEvent(args.calendar, tailIcs, newUid);
            await service.updateEvent(args.calendar, args.uid, split.before, {
              url: rawObj.url,
              etag: rawObj.etag,
            });
            return ok({ event: created });
          }
        }

        // Non-exception path (span "all", or non-recurring event): mutate the
        // existing object in place — preserves RRULE/EXDATE/RDATE, exception
        // overrides, attendee participation state, STATUS, and unknown props.
        const updatedIcs = updateMasterEventIcs(rawObj.data, updates);
        return ok({
          event: await service.updateEvent(args.calendar, args.uid, updatedIcs, {
            url: rawObj.url,
            etag: rawObj.etag,
          }),
        });
      }),
  },
  {
    name: "move_event",
    title: "Move Event",
    description:
      "Move an event to another calendar, equivalent to reassigning its calendar in a CalDAV client. Both calendars must belong to the same account.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        calendar: CALENDAR_PROP,
        uid: { type: "string", description: "Event UID to move" },
        targetCalendar: {
          type: "string",
          description: "Destination provider-prefixed calendar ID, on the same account",
        },
      },
      required: ["calendar", "uid", "targetCalendar"],
    },
    outputSchema: singleEventSchema,
    handler: (args: { calendar: string; uid: string; targetCalendar: string }, service) =>
      run(async () => {
        const { meta } = await service.getEventWithMeta(args.calendar, args.uid);
        return ok({
          event: await service.moveEvent(args.calendar, args.uid, args.targetCalendar, meta),
        });
      }),
  },
  {
    name: "delete_event",
    title: "Delete Event",
    description:
      "Delete a calendar event by UID. Asks the user to confirm first, unless it is excluding a single occurrence of a recurring event (span 'this'), which is recoverable — except on someone else's invitation, where excluding it also declines it. span 'future' ends a recurring series just before the given occurrence, keeping earlier occurrences and their history. For a recurring event, pass the occurrenceDate the user means: with span 'all' or 'future', the user is then asked to choose between just that occurrence, it and all later ones, or the entire series, starting from the span you passed. Without occurrenceDate, span 'all' can only ask about the whole series.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        calendar: CALENDAR_PROP,
        uid: { type: "string", description: "Event UID to delete" },
        occurrenceDate: {
          type: "string",
          description:
            "ISO 8601 date of the specific occurrence to delete. Required when span is 'this' or 'future' on a recurring event, and lets the user pick the span when it is 'all'. Get this value from list_events results.",
        },
        span: {
          type: "string",
          enum: ["this", "all", "future"],
          description:
            "'this' deletes only this occurrence, 'future' deletes this occurrence and every later one (the series ends just before it), 'all' deletes the entire series. Default: all.",
        },
      },
      required: ["calendar", "uid"],
    },
    outputSchema: deleteResultSchema,
    handler: async (
      args: { calendar: string; uid: string; occurrenceDate?: string; span?: Span },
      service,
      ctx,
    ) => {
      const span = args.span ?? "all";

      return run(async () => {
        // Read first, whatever the span: the question names the event, not its
        // UID (#198), and whether it recurs decides which question is asked.
        const { event: existing, meta: eventMeta } = await service.getEventWithMeta(
          args.calendar,
          args.uid,
        );
        const account = accountEmail(service, args.calendar);
        const what = describeEvent(existing, getTimezone(), account);
        const where = calendarName(args.calendar);
        // Who else hears about it (#198): the organizer of an invitation, or
        // the attendees of an event the user organized.
        const notice = deleteNotice(existing, account);
        const told = (question: string) => (notice ? `${question} ${notice}` : question);

        if (span === "future" && !existing.isRecurring) {
          return calFail(
            ErrorCode.VALIDATION_FAILED,
            `Event "${args.uid}" is not recurring — use span 'all' to delete it`,
          );
        }

        const occurrenceDate =
          existing.isRecurring && args.occurrenceDate
            ? seriesOccurrence(args.occurrenceDate, existing.allDay)
            : undefined;
        const invalidDate = occurrenceDate ? checkOccurrenceDate(occurrenceDate) : undefined;

        // span 'all' never needed the occurrence, so one that can't be read
        // only costs the choice: the whole-series question below still runs.
        if (occurrenceDate && !(span === "all" && invalidDate)) {
          if (invalidDate) return invalidDate;
          const rawObj = await service.fetchRawCalendarObject(args.calendar, args.uid);
          const objectMeta = { url: rawObj.url, etag: rawObj.etag };

          // Excluding one occurrence is recoverable — it can be re-added — so
          // an explicit span 'this' is not asked about. Except on an
          // invitation, where it also sends the organizer a decline for that
          // date, which re-adding does not take back (#198).
          if (span === "this") {
            if (isInvitation(existing, account)) {
              const gate = confirmDestructive(
                ctx,
                "confirm_delete_event",
                told(
                  `Remove the occurrence on ${friendlyInstant(occurrenceDate, getTimezone())} of ${what} from ${where}?`,
                ),
                { title: "Decline and remove it?" },
              );
              if (gate.status === "interrupt") return gate.result;
            }
            await service.updateEvent(
              args.calendar,
              args.uid,
              excludeOccurrence(rawObj.data, occurrenceDate, existing.allDay),
              objectMeta,
            );
            return ok({ deleted: true, uid: args.uid });
          }

          // 'all' and 'future' remove occurrences for good, and the agent may
          // have picked either for a request the user meant more narrowly, so
          // the user chooses the span (#198), starting from the requested one.
          // `null`: nothing would remain, because the cut is at or before the
          // first occurrence. "This and later ones" would then be the whole
          // series, so it is not offered as something different.
          // `undefined`: the series can't be cut at all — it repeats by RDATE
          // only, or the object holds overrides without a master. Then only
          // "just this one" and "the entire series" are offered; a 'future'
          // request fails as it always has.
          let truncated: string | null | undefined;
          try {
            truncated = truncateRecurrenceIcs(rawObj.data, occurrenceDate, existing.allDay);
          } catch (err) {
            if (span === "future" || !(err instanceof IcsParseError)) throw err;
            truncated = undefined;
          }
          const when = friendlyInstant(occurrenceDate, getTimezone());
          const choices: Array<{ value: Span; title: string }> = [
            { value: "this", title: `Just this one (${when})` },
          ];
          if (typeof truncated === "string") {
            choices.push({ value: "future", title: "This and all later ones" });
          }
          choices.push({ value: "all", title: "The entire series" });

          const gate = chooseDestructive(
            ctx,
            "confirm_delete_event",
            told(
              truncated === null
                ? `Delete ${what} from ${where}? ${when} is its first occurrence, so removing it and every later one deletes the whole series. Deleting the series cannot be undone; removing just this one can.`
                : truncated === undefined
                  ? `Delete ${what} from ${where}? You can remove just the occurrence on ${when}, or the whole series. Only removing just this one can be undone.`
                  : `Delete ${what} from ${where}? You can remove just the occurrence on ${when}, that one and every later one (earlier ones are kept), or the whole series. Only removing just this one can be undone.`,
            ),
            {
              choices,
              default: span === "future" && truncated === null ? "all" : span,
              title: "Delete which?",
            },
          );
          if (gate.status === "interrupt") return gate.result;

          if (gate.value === "this") {
            await service.updateEvent(
              args.calendar,
              args.uid,
              excludeOccurrence(rawObj.data, occurrenceDate, existing.allDay),
              objectMeta,
            );
          } else if (gate.value === "future" && typeof truncated === "string") {
            await service.updateEvent(args.calendar, args.uid, truncated, objectMeta);
          } else {
            await service.deleteEvent(args.calendar, args.uid, eventMeta);
          }
          return ok({ deleted: true, uid: args.uid });
        }

        if (existing.isRecurring && span !== "all") {
          return calFail(
            ErrorCode.VALIDATION_FAILED,
            `occurrenceDate is required when span is '${span}' on a recurring event`,
          );
        }

        // What is left removes the calendar object outright: the whole series
        // (no occurrence named), or a one-off event — including `span: "this"`
        // on a non-recurring event, which is the same irreversible delete.
        // Keying the gate off `span` alone would let an agent delete a one-off
        // event unconfirmed simply by passing the narrower-sounding span.
        const gate = confirmDestructive(
          ctx,
          "confirm_delete_event",
          told(
            existing.isRecurring
              ? `Delete the whole series ${what} from ${where}? Every occurrence is removed. This cannot be undone.`
              : `Delete ${what} from ${where}? This cannot be undone.`,
          ),
          {
            title: deleteTitle(
              existing,
              existing.isRecurring ? "Delete the series?" : "Delete it?",
              account,
            ),
          },
        );
        if (gate.status === "interrupt") return gate.result;

        await service.deleteEvent(args.calendar, args.uid, eventMeta);
        return ok({ deleted: true, uid: args.uid });
      });
    },
  },
  {
    name: "create_events_batch",
    title: "Create Events (Batch)",
    description: "Create multiple events at once. Returns created event count.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        calendar: CALENDAR_PROP,
        events: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "Event title" },
              start: {
                type: "string",
                description:
                  "Start time (ISO 8601). A time with no offset is wall-clock time in the configured time zone; for an all-day event pass a date (YYYY-MM-DD).",
              },
              end: {
                type: "string",
                description:
                  "End time (ISO 8601). A time with no offset is wall-clock time in the configured time zone; for an all-day event pass a date (YYYY-MM-DD).",
              },
              allDay: { type: "boolean", description: "All-day event flag (default: false)" },
              location: { type: "string", description: "Event location" },
              description: { type: "string", description: "Event description" },
              attendees: ATTENDEES_PROP("List of attendee email addresses to invite."),
              alarms: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    type: {
                      type: "string",
                      enum: ["relative", "absolute"],
                      description: "Alarm type",
                    },
                    trigger: {
                      description:
                        "Seconds offset (negative=before event) for relative, or ISO 8601 datetime for absolute",
                    },
                  },
                  required: ["type", "trigger"],
                },
                description: "Event reminders/alarms",
              },
              categories: CATEGORIES_PROP,
              recurrenceRule: {
                type: "string",
                description:
                  "RFC 5545 RRULE string for a recurring event (e.g., 'FREQ=WEEKLY;BYDAY=MO'). FREQ is required.",
              },
              availability: {
                type: "string",
                enum: ["busy", "free"],
                description:
                  "Free/busy transparency. 'busy' (default) blocks the time; 'free' marks the time as available.",
              },
            },
            required: ["title", "start", "end"],
          },
          description: "Array of events to create",
        },
      },
      required: ["calendar", "events"],
    },
    outputSchema: batchCreateSchema,
    handler: (args: { calendar: string; events: EventInput[] }, service) =>
      run(async () => {
        const accountEmail = service.getAccountEmail(args.calendar);
        const createdEvents = [];
        try {
          for (const input of args.events) {
            const organizer =
              input.attendees && input.attendees.length > 0 ? { email: accountEmail } : undefined;
            const icsString = generateEventIcs({
              ...input,
              organizer,
              timezone: getTimezone(),
            });
            const uidMatch = icsString.match(/UID:(.+)/);
            const uid = uidMatch ? uidMatch[1].trim() : crypto.randomUUID();
            createdEvents.push(await service.createEvent(args.calendar, icsString, uid));
          }
        } catch (err) {
          if (err instanceof IcsGenerateError) {
            return calFail(ErrorCode.VALIDATION_FAILED, err.message);
          }
          throw err;
        }
        return ok({ created: createdEvents.length, events: createdEvents });
      }),
  },
  {
    name: "import_ics",
    title: "Import iCalendar",
    description: "Import events from iCalendar (.ics) content into a calendar.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        calendar: CALENDAR_PROP,
        icsContent: { type: "string", description: "Raw iCalendar content string" },
      },
      required: ["calendar", "icsContent"],
    },
    outputSchema: importResultSchema,
    handler: (args: { calendar: string; icsContent: string }, service) =>
      run(async () => {
        let groups: ReturnType<typeof splitIcsByUid>;
        try {
          groups = splitIcsByUid(args.icsContent);
        } catch (err) {
          if (err instanceof IcsParseError) return calFail(ErrorCode.INVALID_ICS, err.message);
          throw err;
        }
        if (groups.length === 0) {
          return calFail(ErrorCode.INVALID_ICS, "No events found in ICS content");
        }
        const failures = new Map<string, string>();
        const write = async ({ uid, ics }: (typeof groups)[number]) => {
          try {
            await service.createEvent(args.calendar, ics, uid);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            // One dropped connection can take several writes with it, and the
            // server may have finished any of them. Sending one again to find
            // out is left to the caller: the write is refused if it is there.
            failures.set(
              uid,
              err instanceof ConnectionError ? `${message}. ${UNANSWERED}` : message,
            );
          }
        };
        // One at a time until one is in: the first write of a process also logs
        // in and lists the calendars, which the others then share, and a server
        // that refuses everything is asked no faster than before.
        let next = 0;
        while (next < groups.length && failures.size === next) await write(groups[next++]);
        const writeRest = async () => {
          while (next < groups.length) await write(groups[next++]);
        };
        await Promise.all(Array.from({ length: IMPORT_WRITES }, writeRest));

        // In the file's order, whatever order the writes finished in.
        const written = groups.map((g) => g.uid).filter((uid) => !failures.has(uid));
        const failed = groups.flatMap(({ uid }) => {
          const message = failures.get(uid);
          return message === undefined ? [] : [{ uid, message }];
        });
        const stored = await service.getEvents(args.calendar, written);
        return ok({
          imported: written.length,
          ...(failed.length > 0 ? { failed } : {}),
          events: written.map((uid) => stored.get(uid) ?? { uid }),
        });
      }),
  },
  {
    name: "get_free_busy",
    title: "Get Free/Busy",
    description:
      "When is a calendar busy? Returns the busy periods in a date range — merged, typed as busy, tentative or unavailable — without event details, so availability questions cost one call and expose nothing else. Times come back in the configured time zone with their offset. Uses the server's own free-busy-query where it supports one, otherwise computes from the events. Use find_free_slots to get the free windows of a given length instead.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        calendars: {
          type: "array",
          items: { type: "string", description: "Provider-prefixed calendar ID" },
          description:
            "Provider-prefixed calendar IDs to report on. If omitted, uses all calendars.",
        },
        start: {
          type: "string",
          description:
            "Start of range (ISO 8601). A date means midnight, and a time with no offset is read, in the configured time zone.",
        },
        end: {
          type: "string",
          description:
            "End of range (ISO 8601). A date means midnight, and a time with no offset is read, in the configured time zone.",
        },
        includeAllDayAsBusy: {
          type: "boolean",
          description:
            "Treat all-day events as busy when computing from events (default: false). A server-side answer decides this itself.",
        },
        ignoreTentative: {
          type: "boolean",
          description: "If true, tentative periods are left out (default: false)",
        },
      },
      required: ["start", "end"],
    },
    outputSchema: freeBusySchema,
    handler: (
      args: {
        calendars?: string[];
        start: string;
        end: string;
        includeAllDayAsBusy?: boolean;
        ignoreTentative?: boolean;
      },
      service,
    ) =>
      run(async () => {
        const invalid = checkRange(args.start, args.end);
        if (invalid) return invalid;
        let calendarIds = args.calendars;
        if (!calendarIds || calendarIds.length === 0) {
          calendarIds = (await service.listCalendars()).map((c) => c.calendarId);
        }
        const { busy, sources } = await service.getFreeBusy(calendarIds, args.start, args.end, {
          includeAllDayAsBusy: args.includeAllDayAsBusy ?? false,
          ignoreTentative: args.ignoreTentative ?? false,
        });
        // Rendered in TZ like every other time this server returns.
        const zone = usableTimezone(getTimezone());
        const local = (iso: string) => formatInTimezone(iso, zone);
        return ok({
          start: local(args.start),
          end: local(args.end),
          busy: busy.map((p) => ({ ...p, start: local(p.start), end: local(p.end) })),
          count: busy.length,
          sources,
        });
      }),
  },
  {
    name: "find_free_slots",
    title: "Find Free Slots",
    description:
      "Find available time slots across specified calendars. Returns free windows matching the requested duration.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      properties: {
        calendars: {
          type: "array",
          items: { type: "string", description: "Provider-prefixed calendar ID" },
          description:
            "Provider-prefixed calendar IDs to check availability against. If omitted, uses all calendars.",
        },
        start: {
          type: "string",
          description:
            "Start of search range (ISO 8601). A date means midnight, and a time with no offset is read, in the configured time zone.",
        },
        end: {
          type: "string",
          description:
            "End of search range (ISO 8601). A date means midnight, and a time with no offset is read, in the configured time zone.",
        },
        duration: { type: "number", description: "Minimum slot duration in minutes" },
        preferredStart: {
          type: "string",
          description: "Preferred earliest time (HH:MM, e.g., 08:00)",
        },
        preferredEnd: {
          type: "string",
          description: "Preferred latest time (HH:MM, e.g., 17:00)",
        },
        excludeCalendars: {
          type: "array",
          items: { type: "string", description: "Provider-prefixed calendar ID to exclude" },
          description: "Calendar IDs to exclude from busy time calculation",
        },
        includeAllDayAsBusy: {
          type: "boolean",
          description: "Treat all-day events as busy (default: false)",
        },
        ignoreTentative: {
          type: "boolean",
          description: "If true, tentative events don't block slots (default: false)",
        },
      },
      required: ["start", "end", "duration"],
    },
    outputSchema: freeSlotsSchema,
    handler: (
      args: {
        calendars?: string[];
        start: string;
        end: string;
        duration: number;
        preferredStart?: string;
        preferredEnd?: string;
        excludeCalendars?: string[];
        includeAllDayAsBusy?: boolean;
        ignoreTentative?: boolean;
      },
      service,
    ) =>
      run(async () => {
        const invalid = checkRange(args.start, args.end);
        if (invalid) return invalid;
        let calendarIds = args.calendars;
        if (!calendarIds || calendarIds.length === 0) {
          const allCals = await service.listCalendars();
          calendarIds = allCals.map((c: { calendarId: string }) => c.calendarId);
        }
        const slots = await service.findFreeSlots(
          calendarIds,
          args.start,
          args.end,
          args.duration,
          {
            preferredStart: args.preferredStart,
            preferredEnd: args.preferredEnd,
            ignoreTentative: args.ignoreTentative ?? false,
            excludeCalendars: args.excludeCalendars,
            includeAllDayAsBusy: args.includeAllDayAsBusy ?? false,
          },
        );
        return ok({ slots, count: slots.length });
      }),
  },
];

/** Every tool, with its time arguments read in TZ (see `zonedArgs`). */
export const CALENDAR_TOOLS: ReadonlyArray<ToolDef<IcsCalendarBackend>> = TOOLS.map(withZonedArgs);

/**
 * The series with one occurrence excluded: an EXDATE for it, and any override
 * of it removed — matched by resolved instant (handles both UTC and TZID-form
 * RECURRENCE-ID) rather than a literal-text regex.
 */
function excludeOccurrence(ics: string, occurrenceDate: string, allDay: boolean): string {
  return removeExceptionFromIcs(
    addExdateToIcs(ics, occurrenceDate, allDay),
    occurrenceDate,
    allDay,
  );
}

/**
 * The account's own address on this calendar's provider, or undefined when it
 * can't be told. Only used to decide whether an event is someone else's.
 */
function accountEmail(service: IcsCalendarBackend, calendarId: string): string | undefined {
  try {
    return service.getAccountEmail(calendarId);
  } catch {
    return undefined;
  }
}
