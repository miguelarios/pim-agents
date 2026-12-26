import { randomBytes } from "node:crypto";
import {
  type CalDavAccount,
  type CalDavConfig,
  CalendarError,
  ErrorCode,
  PimError,
  ValidationError,
  checkDavCollectionResponse,
  formatInTimezone,
  getLocalDateParts,
  getTimezone,
  parseInTimezone,
  toPimError,
  usableTimezone,
  zonedTimeToUtc,
} from "@miguelarios/pim-core";
import {
  type FreeBusyPeriod,
  type ParsedEvent,
  type TimeRange,
  generateVTimezoneIcs,
  parseIcsEvents,
  parseIcsFreeBusy,
} from "@miguelarios/pim-core/ics";
import { type DAVCalendar, type DAVCalendarObject, DAVClient } from "tsdav";
import { allDayDate } from "../localDate.js";
import type { IcsCalendarBackend } from "../providers/CalendarBackend.js";
import type {
  CalendarCollection,
  CalendarInfo,
  CalendarObjectMeta,
  EventFull,
  EventSummary,
  FindFreeSlotsOptions,
  FreeBusyOptions,
  FreeBusyResult,
  FreeBusySource,
  FreeSlot,
  ReachableCalendars,
  UnavailableProvider,
} from "../providers/types.js";
import { mapInOrder } from "./concurrency.js";
import {
  type CalendarSharing,
  SHARING_PROPFIND_BODY,
  type ShareAccess,
  buildShareBody,
  buildUnshareBody,
  parseSharing,
} from "./sharing.js";
import {
  deleteCachedObject,
  getCachedObject,
  moveCachedCalendar,
  purgeCachedCalendar,
  setCachedObject,
  setCachedObjects,
} from "./urlCache.js";

export type {
  CalendarInfo,
  CalendarCollection,
  EventSummary,
  EventFull,
  FreeSlot,
  FindFreeSlotsOptions,
  CalendarObjectMeta,
  FreeBusyOptions,
  FreeBusySource,
  FreeBusyResult,
  ReachableCalendars,
  UnavailableProvider,
} from "../providers/types.js";

/**
 * `fetch` for tsdav's `fetchCalendars`, which follows the listing with one
 * request per calendar, all at once, for its supported reports. Nothing here
 * reads those, so they are answered empty without asking the server.
 */
const withoutReportSets: typeof fetch = async (input, init) =>
  typeof init?.body === "string" && init.body.includes("supported-report-set")
    ? new Response(null)
    : fetch(input, init);

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** A provider's error, named, with the original's code and retryability. */
class ProviderError extends PimError {
  constructor(providerId: string, original: PimError) {
    super(
      `Calendar provider "${providerId}": ${original.message}`,
      original.code,
      original.isRetryable,
    );
    this.cause = original;
  }
}

/**
 * The provider's error as a new PimError naming which provider failed. A new
 * object rather than an edited message, so the caller's error and its stack
 * are left alone and naming it twice cannot stack prefixes.
 */
function providerError(providerId: string, error: unknown): Error {
  return new ProviderError(providerId, toPimError(asError(error)));
}

/**
 * `[start, end)` widened by a day on each side, for asking the server and the
 * parser. Both read an all-day (floating DATE) event as its UTC day, which
 * can fall outside a range bounded by local midnights even though the event's
 * local day is inside it. A recurring occurrence is also kept only when it
 * *starts* in range. The caller filters the results back to the real range.
 */
function widened(start: string, end: string): { start: string; end: string } {
  const DAY = 86_400_000;
  return {
    start: new Date(Date.parse(start) - DAY).toISOString(),
    end: new Date(Date.parse(end) + DAY).toISOString(),
  };
}

/** Above this, listing the whole range costs about as much as naming each event. */
const MAX_EXPANDED_SEPARATELY = 100;

/**
 * Whether one of `props` contains `text` anywhere in a stored calendar object,
 * in any case, without parsing it: lines are unfolded and TEXT escapes undone,
 * as the parser does.
 */
function mentions(ics: string, text: string, props: string[]): boolean {
  // toLowerCase writes a capital sigma in two ways, depending on its neighbours,
  // which here include the property name.
  const lower = (s: string) => s.toLowerCase().replaceAll("ς", "σ");
  const name = new RegExp(`^(?:${props.join("|")})[;:]`, "i");
  const wanted = lower(text);
  return ics
    .replace(/\r?\n[ \t]/g, "")
    .split("\n")
    .some(
      (line) =>
        name.test(line) &&
        lower(
          line.replace(/\\([\\;,nN])/g, (_, c) => (c === "n" || c === "N" ? "\n" : c)),
        ).includes(wanted),
    );
}

/** The little an event contributes to a free/busy answer. */
interface BusyCandidate {
  start: string;
  end: string;
  status: string | null;
  availability: string | null;
  allDay: boolean;
  calendarId: string;
}

/**
 * Merges overlapping or touching periods of the same type; output is sorted
 * by start. Periods are visited in start order, so by the time one is
 * considered every merged interval of its type that could overlap it already
 * exists, and there is at most one: two intervals of the same type that
 * overlapped each other would have been merged when the second arrived. That
 * is why matching against any existing interval, not just the last, is both
 * safe and needed — the last interval may be of another type.
 */
export function mergeFreeBusy(periods: FreeBusyPeriod[]): FreeBusyPeriod[] {
  const sorted = [...periods].sort(
    (a, b) => a.start.localeCompare(b.start) || a.type.localeCompare(b.type),
  );
  const out: FreeBusyPeriod[] = [];
  for (const period of sorted) {
    const last = out.find(
      (p) => p.type === period.type && p.end >= period.start && p.start <= period.end,
    );
    if (last) {
      if (period.end > last.end) last.end = period.end;
      if (period.start < last.start) last.start = period.start;
    } else {
      out.push({ ...period });
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

/** Derives a URL slug from a display name; falls back to a random one when nothing survives. */
function slugify(displayName: string): string {
  const slug = displayName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `calendar-${randomBytes(4).toString("hex")}`;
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
 * Namespace declarations for every collection-level request this service makes.
 * `ical` is Apple's, and is where `calendar-color` lives — the same property
 * tsdav's `fetchCalendars` reads back as `calendarColor`, so a colour written
 * here is what `list_calendars` reports.
 */
const CALENDAR_DAV_NAMESPACES = {
  "xmlns:d": "DAV:",
  "xmlns:cal": "urn:ietf:params:xml:ns:caldav",
  "xmlns:ical": "http://apple.com/ns/ical/",
} as const;

/**
 * The collection properties asked for in the calendar listing: tsdav's own
 * set, plus RFC 7809's `calendar-timezone-id`, Apple's `calendar-order` and
 * the user's privileges, which tsdav does not request by default and only
 * hands back through `projectedProps`. Prefixes are tsdav's namespace shorthands.
 */
const CALENDAR_LIST_PROPS = {
  "c:calendar-description": {},
  "c:calendar-timezone": {},
  "c:calendar-timezone-id": {},
  "d:displayname": {},
  "ca:calendar-color": {},
  "ca:calendar-order": {},
  "cs:getctag": {},
  "d:resourcetype": {},
  "c:supported-calendar-component-set": {},
  "d:sync-token": {},
  "d:current-user-privilege-set": {},
} as const;
const CALENDAR_LIST_PROJECTION = {
  calendarTimezoneId: true,
  calendarOrder: true,
  currentUserPrivilegeSet: true,
} as const;

/**
 * Requests in flight for one call that reads every calendar. Few, because the
 * providers' rate limits are not known: `list_events` has always sent one per
 * calendar at once, so this asks no more of a server than that does.
 */
const CALENDARS_AT_ONCE = 3;

/** The statuses of a server refusing a request because of how many it is getting. */
const TOO_MANY = new Set([429, 503]);

/** Such a refusal where the caller would otherwise carry on without an answer. */
class TooManyRequests extends Error {}

const isTooMany = (error: unknown): boolean =>
  error instanceof TooManyRequests ||
  /^[\w ]+ failed: (?:\w+ returned )?(?:429|503)\b/.test(asError(error).message);

/** Events asked for in one multiget, so that a large import stays in answerable pieces. */
const EVENTS_PER_READ = 50;

/**
 * The calendar's default zone as an IANA name: RFC 7809's id property when
 * the server sends it, else the TZID of the VTIMEZONE in `calendar-timezone`.
 */
function timezoneOf(calendar: unknown): string | null {
  const c = calendar as {
    timezone?: unknown;
    projectedProps?: { calendarTimezoneId?: unknown };
  };
  const id = c.projectedProps?.calendarTimezoneId;
  if (typeof id === "string" && id.trim()) return id.trim();
  if (typeof c.timezone === "string") {
    const match = c.timezone.match(/^TZID:(.+?)\r?$/m);
    if (match) return match[1].trim();
  }
  return null;
}

function orderOf(calendar: unknown): number | null {
  const raw = (calendar as { projectedProps?: { calendarOrder?: unknown } }).projectedProps
    ?.calendarOrder;
  if (typeof raw === "number" && Number.isInteger(raw)) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

function descriptionOf(calendar: unknown): string | null {
  const d = (calendar as { description?: unknown }).description;
  return typeof d === "string" && d.length > 0 ? d : null;
}

/** An IANA zone name the runtime knows, returned trimmed. */
function normalizeCalendarTimezone(timezone: string): string {
  const trimmed = timezone.trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
  } catch {
    throw new ValidationError(
      `Invalid timezone "${timezone}" — use an IANA zone name (e.g. America/Chicago)`,
      "timezone",
    );
  }
  if (generateVTimezoneIcs(trimmed) === null) {
    throw new ValidationError(
      `Timezone "${timezone}" has no VTIMEZONE definition available to write`,
      "timezone",
    );
  }
  return trimmed;
}

function normalizeCalendarOrder(order: number): number {
  if (!Number.isInteger(order) || order < 0) {
    throw new ValidationError(`Invalid order ${order} — use a non-negative integer`, "order");
  }
  return order;
}

/**
 * The property that carries a calendar's default zone. Only RFC 4791's
 * `calendar-timezone` (a VTIMEZONE) is written: RFC 7809's
 * `calendar-timezone-id` is not implemented by SabreDAV-based servers, and a
 * PROPPATCH is all-or-nothing, so including it would fail the whole update
 * there. The id form is still read when a server sends it.
 */
function calendarTimezoneProps(timezone: string | undefined): Record<string, string> {
  if (timezone === undefined) return {};
  const vtimezone = generateVTimezoneIcs(timezone);
  return vtimezone === null ? {} : { "cal:calendar-timezone": vtimezone };
}

/** tsdav types `displayName` loosely; calendars without one read as "". */
function displayNameOf(calendar: unknown): string {
  const name = (calendar as { displayName?: unknown } | null | undefined)?.displayName;
  return typeof name === "string" ? name : "";
}

/**
 * Validates a calendar colour and returns it unchanged. Apple clients write the
 * 8-digit form, so both are accepted; the value is passed through verbatim
 * rather than reformatted, since it is what reads back out of `calendarColor`.
 */
function normalizeCalendarColor(color: string): string {
  const trimmed = color.trim();
  if (!/^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(trimmed)) {
    throw new ValidationError(
      `Invalid color "${color}" — use #RRGGBB or #RRGGBBAA (e.g. #3B82F6)`,
      "color",
    );
  }
  return trimmed;
}

/**
 * Wiring for the shared DAV collection response checker, so every collection
 * verb in this service speaks CalendarError rather than a generic failure.
 */
const CALENDAR_DAV_CHECK = {
  resource: "calendar",
  notFound: (url: string) =>
    new CalendarError(`Calendar not found: ${url}`, ErrorCode.CALENDAR_NOT_FOUND),
  failed: (message: string) => new CalendarError(message, ErrorCode.OPERATION_FAILED),
};

// Build the conventional CalDAV href for an event: <calendar-url>/<uid>.ics.
// Accepts absolute (https://host/path/) or relative (/path/) calendar URLs;
// uses the URL constructor when possible and falls back to string concat so
// unit tests with relative URLs work the same as production CalDAV responses.
export function buildCanonicalHref(calendarUrl: string, uid: string): string | null {
  if (!calendarUrl || !uid) return null;
  const filename = `${uid}.ics`;
  try {
    return new URL(filename, calendarUrl).href;
  } catch {
    const base = calendarUrl.endsWith("/") ? calendarUrl : `${calendarUrl}/`;
    return `${base}${filename}`;
  }
}

// Diagnostic: when CAL_MCP_DEBUG=1, findCalendarObject appends timing
// breadcrumbs here. The server flushes them into the next tool response so
// users can see where time is going even when the MCP process's stderr is
// swallowed by the harness (e.g., mcporter).
export const DEBUG_TIMINGS: Array<{ op: string; step: string; ms: number; count?: number }> = [];
export function drainDebugTimings(): Array<{
  op: string;
  step: string;
  ms: number;
  count?: number;
}> {
  const out = DEBUG_TIMINGS.slice();
  DEBUG_TIMINGS.length = 0;
  return out;
}

export class CalDavService implements IcsCalendarBackend {
  private accounts: Map<string, CalDavAccount>;
  private clients: Map<string, DAVClient> = new Map();
  private calendarsCache: Map<string, any[]> = new Map();
  private timezone: string;

  constructor(config: CalDavConfig) {
    this.accounts = new Map(config.accounts.map((a) => [a.id, a]));
    // A zone Intl does not know would make every formatted result throw.
    this.timezone = usableTimezone(getTimezone());
  }

  private createClient(account: CalDavAccount): DAVClient {
    return new DAVClient({
      serverUrl: account.url,
      credentials: {
        username: account.username,
        password: account.password,
      },
      authMethod: "Basic",
      defaultAccountType: "caldav",
    });
  }

  private async getClient(account: CalDavAccount): Promise<DAVClient> {
    const existing = this.clients.get(account.id);
    if (existing) return existing;

    const client = this.createClient(account);
    await client.login();
    this.clients.set(account.id, client);
    return client;
  }

  /**
   * `work` for several calendars at once. Results and the error thrown are
   * those of doing one after another, which is also what a server that refuses
   * several at once gets.
   */
  private perCalendar<T>(
    calendarIds: string[],
    work: (calendarId: string, again: boolean) => Promise<T>,
  ): Promise<T[]> {
    // Nothing may be cached yet: one login and listing per account, not one per calendar.
    const ready = new Map<string, Promise<unknown>>();
    const read = async (calendarId: string, again: boolean): Promise<T> => {
      const { account } = this.resolveAccount(calendarId);
      if (again || !ready.has(account.id)) {
        ready.set(
          account.id,
          this.getClient(account).then((client) => this.fetchCalendarsFor(client, account.id)),
        );
      }
      await ready.get(account.id);
      return work(calendarId, again);
    };
    return mapInOrder(calendarIds, CALENDARS_AT_ONCE, read, isTooMany);
  }

  private resolveAccount(calendarId: string): {
    account: CalDavAccount;
    calendarName: string;
  } {
    const slashIndex = calendarId.indexOf("/");
    if (slashIndex === -1) {
      throw new CalendarError(
        `Invalid calendar ID "${calendarId}" — must be "provider/calendar"`,
        ErrorCode.CALENDAR_NOT_FOUND,
      );
    }
    const providerId = calendarId.substring(0, slashIndex);
    const calendarName = calendarId.substring(slashIndex + 1);
    const account = this.accounts.get(providerId);
    if (!account) {
      throw new CalendarError(`Unknown provider "${providerId}"`, ErrorCode.CALENDAR_NOT_FOUND);
    }
    return { account, calendarName };
  }

  private async findCalendar(
    client: DAVClient,
    calendarName: string,
    providerId: string,
  ): Promise<any> {
    const calendars = await this.fetchCalendarsFor(client, providerId);
    const calendar = calendars.find((c) => displayNameOf(c) === calendarName);
    if (!calendar) {
      throw new CalendarError(
        `Calendar "${calendarName}" not found on provider "${providerId}"`,
        ErrorCode.CALENDAR_NOT_FOUND,
      );
    }
    return calendar;
  }

  private async findCalendarObject(
    client: DAVClient,
    calendar: any,
    uid: string,
    calendarId?: string,
  ): Promise<{ url: string; etag?: string; data?: string }> {
    const debug = process.env.CAL_MCP_DEBUG === "1";
    const timings: Array<{ step: string; ms: number; count?: number }> = [];
    const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      const t0 = Date.now();
      const v = await fn();
      const ms = Date.now() - t0;
      const entry: { step: string; ms: number; count?: number } = { step: name, ms };
      if (Array.isArray(v)) entry.count = v.length;
      timings.push(entry);
      if (debug) {
        process.stderr.write(`[cal-mcp] ${name}: ${ms}ms\n`);
        DEBUG_TIMINGS.push({ op: `findCalendarObject(${uid})`, ...entry });
      }
      return v;
    };

    // 1) Canonical-URL fast path. CalDAV convention (RFC 4791) and the
    // tsdav/ts-caldav/apple/baikal defaults all store an event at
    // <calendar.url>/<uid>.ics. Try that URL directly — one round trip, no
    // search, no cache required. Kills the cold-cache penalty for all events
    // created by cal-mcp or by any conventional client.
    const canonicalUrl = buildCanonicalHref((calendar as { url: string }).url, uid);
    if (canonicalUrl) {
      try {
        const probe = await step("fetchCalendarObjects(canonical URL)", () =>
          client.fetchCalendarObjects({ calendar, objectUrls: [canonicalUrl] }),
        );
        for (const obj of probe) {
          if (!obj.data) continue;
          const events = parseIcsEvents(obj.data);
          if (events.some((e) => e.uid === uid)) {
            if (calendarId) setCachedObject(calendarId, uid, { url: obj.url, etag: obj.etag });
            return obj as { url: string; etag?: string; data?: string };
          }
        }
      } catch {
        // Some servers 404 on unknown URLs instead of returning empty.
      }
    }

    // 2) Cached-URL fast path. Handles events whose URL doesn't follow the
    // canonical convention (e.g., created by a third-party client that
    // chose a random filename).
    if (calendarId) {
      const cached = getCachedObject(calendarId, uid);
      if (cached) {
        const targeted = await step("fetchCalendarObjects(cached URL)", () =>
          client.fetchCalendarObjects({ calendar, objectUrls: [cached.url] }),
        );
        for (const obj of targeted) {
          if (!obj.data) continue;
          const events = parseIcsEvents(obj.data);
          if (events.some((e) => e.uid === uid)) {
            // Refresh etag if changed server-side
            if (obj.etag && obj.etag !== cached.etag) {
              setCachedObject(calendarId, uid, { url: cached.url, etag: obj.etag });
            }
            return obj as { url: string; etag?: string; data?: string };
          }
        }
        // Cache stale (event moved/deleted) — drop entry and fall through.
        deleteCachedObject(calendarId, uid);
      }
    }

    // Use a CalDAV calendar-query REPORT with a UID text-match filter so the
    // server returns only the target event instead of the entire calendar.
    const uidFilter = {
      "comp-filter": {
        _attributes: { name: "VCALENDAR" },
        "comp-filter": {
          _attributes: { name: "VEVENT" },
          "prop-filter": {
            _attributes: { name: "UID" },
            "text-match": { _text: uid },
          },
        },
      },
    };

    const filtered = await step("fetchCalendarObjects(UID filter)", () =>
      client.fetchCalendarObjects({ calendar, filters: uidFilter }),
    );
    for (const obj of filtered) {
      if (!obj.data) continue;
      const events = parseIcsEvents(obj.data);
      if (events.some((e) => e.uid === uid)) {
        if (calendarId) setCachedObject(calendarId, uid, { url: obj.url, etag: obj.etag });
        return obj as { url: string; etag?: string; data?: string };
      }
    }

    // Fallback: some CalDAV servers ignore UID prop-filter. Scan all objects,
    // and opportunistically populate the cache with every UID we see so the
    // next call for any of them hits the fast path.
    const all = await step("fetchCalendarObjects(full scan)", () =>
      client.fetchCalendarObjects({ calendar }),
    );
    let hit: { url: string; etag?: string; data?: string } | null = null;
    for (const obj of all) {
      if (!obj.data) continue;
      // Cheap substring pre-check: skip full ICS parse when the UID isn't
      // even mentioned in the raw blob. ~100x faster on CPU for large
      // calendars — no TZID / rrule expansion cost per object.
      if (!obj.data.includes(uid)) continue;
      const events = parseIcsEvents(obj.data);
      // Cache every UID we see in a matched blob (usually just one, sometimes
      // a few for recurrence exceptions sharing a UID with overrides).
      for (const e of events) {
        if (calendarId && e.uid) {
          setCachedObject(calendarId, e.uid, { url: obj.url, etag: obj.etag });
        }
      }
      if (events.some((e) => e.uid === uid)) {
        hit = obj as { url: string; etag?: string; data?: string };
        break; // nothing more to do — substring check already filtered non-matches
      }
    }
    if (hit) return hit;
    const summary = timings
      .map((t) => `${t.step}=${t.ms}ms${t.count != null ? `(${t.count})` : ""}`)
      .join(" ");
    throw new CalendarError(
      `Event "${uid}" not found (${summary})`,
      ErrorCode.EVENT_NOT_FOUND,
      uid,
    );
  }

  private hasWritePrivilege(privileges: Array<Record<string, unknown>>): boolean {
    return privileges.some(
      (p) => p.write !== undefined || p["write-content"] !== undefined || p.bind !== undefined,
    );
  }

  private async fetchPrivileges(
    client: DAVClient,
    calendarUrl: string,
    again: boolean,
  ): Promise<boolean> {
    try {
      const responses = await (client as any).propfind({
        url: calendarUrl,
        props: {
          "d:current-user-privilege-set": {},
        },
        depth: "0",
      });
      if (!again && TOO_MANY.has(responses?.[0]?.status)) throw new TooManyRequests();
      return this.canWrite(responses?.[0]?.props?.currentUserPrivilegeSet);
    } catch (error) {
      if (error instanceof TooManyRequests) throw error;
      return true; // Default to writable on error
    }
  }

  private canWrite(privSet: any): boolean {
    const privileges = privSet?.privilege;
    if (!privileges) return true; // Default to writable
    return this.hasWritePrivilege(Array.isArray(privileges) ? privileges : [privileges]);
  }

  // Returns the CalDAV account username for the given calendarId. Used by
  // the tool layer to populate ORGANIZER on events that include attendees —
  // without this, strict CalDAV servers reject the PUT with 412 (see
  // updateEvent and generateEventIcs for context).
  getAccountEmail(calendarId: string): string {
    const { account } = this.resolveAccount(calendarId);
    return account.username;
  }

  /**
   * Every calendar on every provider, or an error naming the first provider
   * that could not be listed. For callers that must not act on a partial
   * view — free/busy and free slots, where a missing provider's busy time
   * would read as free.
   */
  async listCalendars(): Promise<CalendarInfo[]> {
    const lists = await mapInOrder(
      [...this.accounts],
      this.accounts.size,
      async ([id, account]) => {
        try {
          return await this.listProviderCalendars(id, account);
        } catch (error) {
          throw providerError(id, error);
        }
      },
    );
    return lists.flat();
  }

  /**
   * The calendars of every provider that answers, plus which ones did not and
   * why (#127). One unreachable provider — a LAN server seen from off that
   * network — no longer hides the others. Only when none answers does this
   * throw, so a single-provider setup fails exactly as before.
   */
  async listReachableCalendars(): Promise<ReachableCalendars> {
    const calendars: CalendarInfo[] = [];
    const unavailable: UnavailableProvider[] = [];
    let firstError: unknown;
    const listings = await Promise.allSettled(
      [...this.accounts].map(([providerId, account]) =>
        this.listProviderCalendars(providerId, account),
      ),
    );
    for (const [i, providerId] of this.listProviders().entries()) {
      const listing = listings[i];
      if (listing.status === "fulfilled") {
        calendars.push(...listing.value);
      } else {
        const error = listing.reason;
        firstError ??= error;
        unavailable.push({ provider: providerId, error: toPimError(asError(error)).message });
      }
    }
    if (unavailable.length > 0 && unavailable.length === this.accounts.size) {
      throw providerError(unavailable[0].provider, firstError);
    }
    return { calendars, unavailable };
  }

  private async listProviderCalendars(
    providerId: string,
    account: CalDavAccount,
  ): Promise<CalendarInfo[]> {
    const client = await this.getClient(account);
    const calendars = await this.fetchCalendarList(client);
    this.calendarsCache.set(providerId, calendars);
    const writable = await mapInOrder(
      calendars,
      CALENDARS_AT_ONCE,
      async (cal, again) => {
        const privSet = cal.projectedProps?.currentUserPrivilegeSet;
        // A server that leaves it out of the listing is asked per calendar.
        return privSet === undefined
          ? this.fetchPrivileges(client, cal.url, again)
          : this.canWrite(privSet);
      },
      isTooMany,
    );
    const out: CalendarInfo[] = [];
    for (const [i, cal] of calendars.entries()) {
      const displayName = displayNameOf(cal);
      const canWrite = writable[i];
      out.push({
        calendarId: `${providerId}/${displayName}`,
        displayName: displayName,
        color: (cal as any).calendarColor ?? null,
        description: descriptionOf(cal),
        timezone: timezoneOf(cal),
        order: orderOf(cal),
        source: providerId,
        readOnly: !canWrite,
        url: cal.url,
        // tsdav parses a bare-integer <getctag> (Nextcloud) as a number. It
        // is still a valid change marker, so keep it, as the string it is typed as.
        // Anything else (xml2js yields {} for an empty <getctag/>) is dropped.
        ...(typeof cal.ctag === "string" || typeof cal.ctag === "number"
          ? { ctag: String(cal.ctag) }
          : {}),
      });
    }
    return out;
  }

  /** The configured provider IDs — the prefix half of every `calendarId`. */
  listProviders(): string[] {
    return [...this.accounts.keys()];
  }

  /**
   * Picks the account a new calendar is created on.
   *
   * Omitting `provider` is only allowed when it cannot be ambiguous. With
   * several accounts configured there is no sensible default — creating on
   * "whichever account sorts first" is not a thing a caller can mean — so it
   * is refused with the list of IDs rather than guessed.
   */
  private resolveProvider(provider?: string): CalDavAccount {
    const known = this.listProviders();
    if (provider !== undefined) {
      const account = this.accounts.get(provider);
      if (!account) {
        throw new ValidationError(
          `Unknown provider "${provider}" — configured providers: ${known.join(", ")}`,
          "provider",
        );
      }
      return account;
    }
    if (known.length === 1) {
      const only = this.accounts.get(known[0]);
      if (only) return only;
    }
    throw new ValidationError(
      `provider is required when several accounts are configured — choose one of: ${known.join(", ")}`,
      "provider",
    );
  }

  /**
   * Resolves a calendarId to the entry it names, so a caller can say what it
   * is about to act on rather than echoing back the string it was handed.
   */
  async findCalendarEntry(calendarId: string): Promise<CalendarCollection> {
    const { account, calendarName } = this.resolveAccount(calendarId);
    try {
      const client = await this.getClient(account);
      const calendar = await this.findCalendar(client, calendarName, account.id);
      return {
        calendarId: calendarId,
        displayName: calendarName,
        url: (calendar as { url: string }).url,
        provider: account.id,
      };
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * One authenticated request to a calendar collection. Sharing uses raw
   * requests rather than tsdav: tsdav's XML handling drops namespace prefixes,
   * which collides `D:invite` with `CS:invite` (see sharing.ts).
   */
  private async collectionRequest(
    calendarId: string,
    method: "PROPFIND" | "POST",
    body: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; statusText: string; text: string; url: string }> {
    const { account, calendarName } = this.resolveAccount(calendarId);
    const client = await this.getClient(account);
    const calendar = await this.findCalendar(client, calendarName, account.id);
    const url = new URL((calendar as { url: string }).url, account.url).toString();
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${account.username}:${account.password}`).toString("base64")}`,
        "Content-Type": "application/xml; charset=utf-8",
        ...headers,
      },
      body,
    });
    return {
      status: response.status,
      statusText: response.statusText,
      text: await response.text(),
      url,
    };
  }

  /** Who a calendar is shared with, and at what access (#47). */
  async getCalendarSharing(calendarId: string): Promise<CalendarSharing> {
    try {
      const res = await this.collectionRequest(calendarId, "PROPFIND", SHARING_PROPFIND_BODY, {
        Depth: "0",
      });
      if (res.status !== 207) {
        throw new CalendarError(
          `Reading sharing for "${calendarId}" failed: ${res.status} ${res.statusText}`,
          ErrorCode.OPERATION_FAILED,
        );
      }
      return parseSharing(res.text);
    } catch (error) {
      if (error instanceof CalendarError || error instanceof ValidationError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Grants (`access` given) or revokes (`access` null) a sharee's access, in
   * whichever sharing dialect the server answered the read with, then returns
   * the calendar's sharing as the server now reports it.
   */
  async changeCalendarShare(
    calendarId: string,
    sharee: string,
    access: ShareAccess | null,
    summary?: string,
  ): Promise<CalendarSharing> {
    if (!sharee.trim()) throw new ValidationError("sharee is required", "sharee");
    const before = await this.getCalendarSharing(calendarId);
    const protocol = before.protocol;
    if (!before.canBeShared || (protocol !== "calendarserver" && protocol !== "owncloud")) {
      throw new ValidationError(
        `Calendar "${calendarId}" cannot be shared through this server: it reports neither CalendarServer nor Nextcloud sharing`,
        "calendar",
      );
    }
    let body: string;
    try {
      body =
        access === null
          ? buildUnshareBody(protocol, sharee)
          : buildShareBody(protocol, sharee, access, summary);
    } catch (error) {
      throw new ValidationError(error instanceof Error ? error.message : String(error), "sharee");
    }
    try {
      const res = await this.collectionRequest(calendarId, "POST", body);
      if (res.status < 200 || res.status >= 300) {
        throw new CalendarError(
          `${access === null ? "Unsharing" : "Sharing"} "${calendarId}" failed: ${res.status} ${res.statusText}`,
          ErrorCode.OPERATION_FAILED,
        );
      }
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
    try {
      return await this.getCalendarSharing(calendarId);
    } catch (error) {
      // The change was applied; only reading it back failed. Saying so keeps a
      // caller from retrying a share, which could send a second invitation.
      const reason = error instanceof Error ? error.message : String(error);
      throw new CalendarError(
        `${access === null ? "Unsharing" : "Sharing"} "${calendarId}" succeeded, but reading the calendar's sharing back failed: ${reason}. Do not repeat the change; call get_calendar_sharing to check.`,
        ErrorCode.OPERATION_FAILED,
      );
    }
  }

  /**
   * Counts the objects in a calendar with a single depth-1 PROPFIND asking only
   * for etags — no ICS bodies cross the wire. Counts calendar *objects*, so a
   * whole recurring series counts once, which is the honest unit for "what is
   * about to be destroyed".
   *
   * Returns `undefined` rather than failing when the server refuses: a count is
   * there to make a confirmation concrete, and losing it should not block the
   * operation.
   */
  async countCalendarObjects(calendarId: string): Promise<number | undefined> {
    try {
      const { account, calendarName } = this.resolveAccount(calendarId);
      const client = await this.getClient(account);
      const calendar = await this.findCalendar(client, calendarName, account.id);
      const url = (calendar as { url: string }).url;
      const responses = await (client as any).propfind({
        url,
        props: { "d:getetag": {} },
        depth: "1",
      });
      const self = collectionPath(url);
      return (responses as Array<{ href?: string }>).filter(
        (r) => r.href && collectionPath(r.href) !== self,
      ).length;
    } catch {
      return undefined;
    }
  }

  /**
   * Creates a calendar collection with MKCALENDAR (RFC 4791 §5.3.1).
   *
   * Unlike CardDAV's extended MKCOL the resourcetype is implied by the method,
   * and the request is atomic — if any property in the body is refused the
   * calendar is not created — so name, description and colour all ride in the
   * one request rather than needing a follow-up PROPPATCH that could half-fail.
   *
   * The request goes through `davRequest` rather than tsdav's `makeCalendar`:
   * that helper's namespace set is fixed and carries no Apple `ical` namespace,
   * so a colour could not ride along. Namespace declarations go in
   * `_attributes` on the root element, where `davRequest` keeps them —
   * document-level attributes are silently dropped.
   */
  async createCalendar(opts: {
    provider?: string;
    displayName: string;
    description?: string;
    color?: string;
    timezone?: string;
    order?: number;
    slug?: string;
  }): Promise<CalendarCollection> {
    const account = this.resolveProvider(opts.provider);

    // A calendar with no display name has no addressable calendarId at all —
    // `provider/` resolves to nothing — so creating one is refused rather than
    // quietly made unreachable.
    if (opts.displayName.trim() === "") {
      throw new ValidationError("displayName cannot be empty", "displayName");
    }
    if (opts.slug !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(opts.slug)) {
      throw new ValidationError(
        `Invalid slug "${opts.slug}" — use lowercase letters, digits and hyphens, starting with a letter or digit`,
        "slug",
      );
    }
    const color = opts.color !== undefined ? normalizeCalendarColor(opts.color) : undefined;
    const timezone =
      opts.timezone !== undefined ? normalizeCalendarTimezone(opts.timezone) : undefined;
    const order = opts.order !== undefined ? normalizeCalendarOrder(opts.order) : undefined;

    const client = await this.getClient(account);
    const existing = await this.fetchCalendarsFor(client, account.id);

    // A second calendar with the same display name on the same provider would
    // make its calendarId ambiguous on *every subsequent call* — the name is
    // not a convenience alias here, it is half the ID, and findCalendar
    // resolves every event operation by exact display-name match. So duplicates
    // are refused rather than suffixed; that also keeps a retried create from
    // minting one.
    const duplicate = existing.find(
      (c) => displayNameOf(c).toLowerCase() === opts.displayName.trim().toLowerCase(),
    );
    if (duplicate) {
      throw new CalendarError(
        `A calendar named "${displayNameOf(duplicate)}" already exists on provider "${account.id}" (${(duplicate as { url: string }).url})`,
        ErrorCode.OPERATION_FAILED,
      );
    }

    const homeUrl = (client as { account?: { homeUrl?: string } }).account?.homeUrl;
    if (!homeUrl) {
      throw new CalendarError(
        `Provider "${account.id}" has no calendar home URL — cannot derive a location for the new calendar`,
        ErrorCode.OPERATION_FAILED,
      );
    }
    const base = homeUrl.endsWith("/") ? homeUrl : `${homeUrl}/`;
    const taken = new Set(existing.map((c) => collectionPath((c as { url: string }).url)));
    if (opts.slug !== undefined && taken.has(collectionPath(base + opts.slug))) {
      // An explicit slug is a request for a specific URL. Suffixing it would
      // hand back a different one than was asked for, observable only by
      // reading the result, so this refuses instead.
      throw new CalendarError(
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
      const [response] = await (client as any).davRequest({
        url,
        init: {
          method: "MKCALENDAR",
          headers: {},
          body: {
            "cal:mkcalendar": {
              _attributes: CALENDAR_DAV_NAMESPACES,
              "d:set": {
                "d:prop": {
                  "d:displayname": opts.displayName,
                  ...(opts.description !== undefined
                    ? { "cal:calendar-description": opts.description }
                    : {}),
                  ...(color !== undefined ? { "ical:calendar-color": color } : {}),
                  ...calendarTimezoneProps(timezone),
                  ...(order !== undefined ? { "ical:calendar-order": String(order) } : {}),
                },
              },
            },
          },
        },
      });
      checkDavCollectionResponse(response, "create", url, CALENDAR_DAV_CHECK);
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }

    // The new collection is not in the cached listing, and findCalendar reads
    // that cache — so drop it or the calendar stays invisible to this process.
    this.calendarsCache.delete(account.id);
    return {
      calendarId: `${account.id}/${opts.displayName}`,
      displayName: opts.displayName,
      url,
      provider: account.id,
    };
  }

  /**
   * Updates a calendar's display name, description and/or colour via PROPPATCH.
   *
   * Renaming changes the calendar's identity: `calendarId` is
   * `provider/DisplayName`, so the old ID stops resolving and the *new* one
   * comes back in the result. The collection URL is untouched — display name
   * and slug are allowed to drift, exactly as in every CalDAV client.
   */
  async updateCalendarMeta(
    calendarId: string,
    opts: {
      displayName?: string;
      description?: string;
      color?: string;
      timezone?: string;
      order?: number;
    },
  ): Promise<CalendarCollection> {
    if (
      opts.displayName === undefined &&
      opts.description === undefined &&
      opts.color === undefined &&
      opts.timezone === undefined &&
      opts.order === undefined
    ) {
      throw new ValidationError(
        "Nothing to change — provide a displayName, color, description, timezone and/or order",
      );
    }
    if (opts.displayName !== undefined && opts.displayName.trim() === "") {
      throw new ValidationError("displayName cannot be empty", "displayName");
    }
    const color = opts.color !== undefined ? normalizeCalendarColor(opts.color) : undefined;
    const timezone =
      opts.timezone !== undefined ? normalizeCalendarTimezone(opts.timezone) : undefined;
    const order = opts.order !== undefined ? normalizeCalendarOrder(opts.order) : undefined;

    const { account, calendarName } = this.resolveAccount(calendarId);
    const client = await this.getClient(account);
    const calendar = await this.findCalendar(client, calendarName, account.id);
    const url = (calendar as { url: string }).url;

    // Renaming onto a name already in use would make that calendarId ambiguous
    // — the same reason create refuses duplicates. The calendar being renamed is
    // excluded so re-applying its own name stays a no-op rather than an error.
    if (opts.displayName !== undefined) {
      const existing = await this.fetchCalendarsFor(client, account.id);
      const clash = existing.find(
        (c) =>
          displayNameOf(c).toLowerCase() === opts.displayName!.trim().toLowerCase() &&
          collectionPath((c as { url: string }).url) !== collectionPath(url),
      );
      if (clash) {
        throw new CalendarError(
          `A calendar named "${displayNameOf(clash)}" already exists on provider "${account.id}" (${(clash as { url: string }).url})`,
          ErrorCode.OPERATION_FAILED,
        );
      }
    }

    try {
      const [response] = await (client as any).davRequest({
        url,
        init: {
          method: "PROPPATCH",
          headers: {},
          body: {
            "d:propertyupdate": {
              _attributes: CALENDAR_DAV_NAMESPACES,
              "d:set": {
                "d:prop": {
                  ...(opts.displayName !== undefined ? { "d:displayname": opts.displayName } : {}),
                  ...(opts.description !== undefined
                    ? { "cal:calendar-description": opts.description }
                    : {}),
                  ...(color !== undefined ? { "ical:calendar-color": color } : {}),
                  ...calendarTimezoneProps(timezone),
                  ...(order !== undefined ? { "ical:calendar-order": String(order) } : {}),
                },
              },
            },
          },
        },
      });
      checkDavCollectionResponse(response, "update", url, CALENDAR_DAV_CHECK);
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      this.calendarsCache.delete(account.id);
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }

    const newDisplayName = opts.displayName ?? calendarName;
    const newCalendarId = `${account.id}/${newDisplayName}`;
    this.calendarsCache.delete(account.id);
    // The UID→URL cache is keyed by calendarId; a rename leaves its entries
    // valid but filed under a key nothing looks up again.
    moveCachedCalendar(calendarId, newCalendarId);

    return {
      calendarId: newCalendarId,
      displayName: newDisplayName,
      url,
      provider: account.id,
    };
  }

  /** Deletes a calendar collection — and with it every event inside. */
  async deleteCalendar(calendarId: string): Promise<CalendarCollection> {
    const { account, calendarName } = this.resolveAccount(calendarId);
    const client = await this.getClient(account);
    const calendar = await this.findCalendar(client, calendarName, account.id);
    const url = (calendar as { url: string }).url;

    try {
      const response = await client.deleteObject({ url });
      checkDavCollectionResponse(response, "delete", url, CALENDAR_DAV_CHECK);
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      this.calendarsCache.delete(account.id);
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }

    this.calendarsCache.delete(account.id);
    purgeCachedCalendar(calendarId);
    return {
      calendarId: calendarId,
      displayName: calendarName,
      url,
      provider: account.id,
    };
  }

  /** Fetches a provider's calendars, populating the shared listing cache. */
  private async fetchCalendarsFor(client: DAVClient, providerId: string): Promise<any[]> {
    const cached = this.calendarsCache.get(providerId);
    if (cached) return cached;
    const calendars = await this.fetchCalendarList(client);
    this.calendarsCache.set(providerId, calendars);
    return calendars;
  }

  private fetchCalendarList(client: DAVClient): Promise<any[]> {
    return client.fetchCalendars({
      props: CALENDAR_LIST_PROPS,
      projectedProps: CALENDAR_LIST_PROJECTION,
      fetch: withoutReportSets,
    });
  }

  /**
   * The expanded objects in `range` that may mention `text` in one of `props`.
   *
   * Expanding is most of the cost of a listing: the server writes out every
   * occurrence, which is slow for it and several times larger to send. So this
   * reads the objects as stored first, and has only those with the text expanded,
   * by the same server, so that they come back exactly as in a listing.
   */
  private async fetchMentioning(
    client: DAVClient,
    calendar: DAVCalendar,
    range: { start: string; end: string },
    text: string,
    props: string[],
  ): Promise<DAVCalendarObject[]> {
    const time = (iso: string) => `${iso.slice(0, 19).replace(/[-:]/g, "")}Z`;
    const stored = await client.calendarQuery({
      url: calendar.url,
      props: { "d:getetag": {}, "c:calendar-data": {} },
      filters: [
        {
          "comp-filter": {
            _attributes: { name: "VCALENDAR" },
            "comp-filter": {
              _attributes: { name: "VEVENT" },
              "time-range": { _attributes: { start: time(range.start), end: time(range.end) } },
            },
          },
        },
      ],
      depth: "1",
    });

    const urls: string[] = [];
    let readable = true;
    for (const { href, props: found } of stored) {
      const data = found?.calendarData?._cdata ?? found?.calendarData;
      if (!href || typeof data !== "string") readable = false;
      else if (mentions(data, text, props)) urls.push(new URL(href, calendar.url).href);
    }
    if (readable && urls.length === 0) return [];
    if (readable && urls.length <= MAX_EXPANDED_SEPARATELY) {
      try {
        const objects = await client.fetchCalendarObjects({
          calendar,
          objectUrls: urls,
          timeRange: range,
          expand: true,
        });
        // A listing has the server's order; a multiget need not keep it.
        const position = new Map(urls.map((url, i) => [url, i]));
        const at = (o: DAVCalendarObject) => position.get(o.url) ?? urls.length;
        return objects.sort((a, b) => at(a) - at(b));
      } catch {
        // Such as an event deleted since the first request: list the range instead.
      }
    }
    return client.fetchCalendarObjects({ calendar, timeRange: range, expand: true });
  }

  async listEvents(
    calendarId: string,
    start: string,
    end: string,
    mentioning?: string,
  ): Promise<EventSummary[]> {
    const { account, calendarName } = this.resolveAccount(calendarId);
    // Populate the URL cache opportunistically so subsequent get/update/delete
    // for any of these UIDs can skip the scan. Filed once at the end: each
    // write replaces the whole cache file.
    const seen = new Map<string, { url: string; etag?: string }>();

    try {
      const client = await this.getClient(account);
      const calendar = await this.findCalendar(client, calendarName, account.id);

      const wide = widened(start, end);
      const objects = !mentioning
        ? await client.fetchCalendarObjects({ calendar, timeRange: wide, expand: true })
        : await this.fetchMentioning(client, calendar, wide, mentioning, ["SUMMARY", "LOCATION"]);

      const summaries: EventSummary[] = [];
      for (const obj of objects) {
        if (!obj.data) continue;
        const parsed = parseIcsEvents(obj.data, wide, this.timezone);
        for (const event of parsed) {
          if (!this.overlaps(event, start, end)) continue;
          if (event.uid && obj.url) {
            seen.set(event.uid, { url: obj.url, etag: obj.etag });
          }
          summaries.push({
            uid: event.uid,
            calendarId: calendarId,
            title: event.title,
            start: event.start,
            end: event.end,
            allDay: event.allDay,
            timeZone: event.timeZone,
            location: event.location,
            status: event.status,
            isRecurring: event.isRecurring,
            occurrenceDate: event.occurrenceDate,
            occurrenceAllDay: event.occurrenceAllDay,
          });
        }
      }

      return summaries;
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      // Also after an object that fails to parse: the ones before it are good.
      setCachedObjects(calendarId, seen);
    }
  }

  async listEventsFull(
    calendarId: string,
    start: string,
    end: string,
    mentioning?: string,
  ): Promise<EventFull[]> {
    const { account, calendarName } = this.resolveAccount(calendarId);

    try {
      const client = await this.getClient(account);
      const calendar = await this.findCalendar(client, calendarName, account.id);

      const wide = widened(start, end);
      const objects = !mentioning
        ? await client.fetchCalendarObjects({ calendar, timeRange: wide, expand: true })
        : await this.fetchMentioning(client, calendar, wide, mentioning, [
            "SUMMARY",
            "LOCATION",
            "DESCRIPTION",
          ]);

      const events: EventFull[] = [];
      for (const obj of objects) {
        if (!obj.data) continue;
        const parsed = parseIcsEvents(obj.data, wide, this.timezone);
        for (const event of parsed) {
          if (!this.overlaps(event, start, end)) continue;
          events.push(this.toEventFull(event, calendarId));
        }
      }

      return events;
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Reads one event: the master by default, or — given `occurrenceDate` — the
   * single occurrence of a recurring event whose RECURRENCE-ID is that instant,
   * exactly as `list_events` would expand it. That covers a plain rule-generated
   * occurrence and an override VEVENT alike: the override's fields (moved time,
   * changed title) come back in place of the master's, which is what a caller
   * holding an `occurrenceDate` from `list_events` needs (#39).
   */
  private async readEvent(
    calendarId: string,
    uid: string,
    occurrenceDate?: string,
  ): Promise<{ event: EventFull; meta: CalendarObjectMeta }> {
    const { account, calendarName } = this.resolveAccount(calendarId);

    try {
      const client = await this.getClient(account);
      const calendar = await this.findCalendar(client, calendarName, account.id);
      const obj = await this.findCalendarObject(client, calendar, uid, calendarId);
      const parsed = parseIcsEvents(obj.data!, undefined, this.timezone);
      const master = parsed.find((e) => e.uid === uid);
      if (!master) {
        throw new CalendarError(`Event "${uid}" not found`, ErrorCode.EVENT_NOT_FOUND, uid);
      }

      const event =
        occurrenceDate === undefined
          ? master
          : this.pickOccurrence(obj.data!, uid, master, occurrenceDate);

      return {
        event: this.toEventFull(event, calendarId),
        meta: { url: obj.url, etag: obj.etag },
      };
    } catch (error) {
      if (error instanceof CalendarError || error instanceof ValidationError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Expands the series over a two-day window around `occurrenceDate` and keeps
   * the instance whose `occurrenceDate` is exactly that instant. The expansion
   * filters on the rule-generated slot (the RECURRENCE-ID), not on an
   * override's own DTSTART, so a moved override is found by its slot like any
   * other occurrence. The window exists because the range is half-open
   * `[start, end)`: a zero-width range would exclude the target itself. The
   * exact match on `occurrenceDate` then keeps the neighbours out.
   */
  private pickOccurrence(
    data: string,
    uid: string,
    master: ParsedEvent,
    occurrenceDate: string,
  ): ParsedEvent {
    // An all-day series names its slots by date (see allDayDate).
    const target = new Date(
      master.allDay ? allDayDate(occurrenceDate, this.timezone) : occurrenceDate,
    ).getTime();
    if (Number.isNaN(target)) {
      throw new ValidationError(
        `Invalid occurrenceDate "${occurrenceDate}" — use an ISO 8601 date-time`,
        "occurrenceDate",
      );
    }
    if (!master.isRecurring) {
      throw new ValidationError(
        `Event "${uid}" is not recurring — omit occurrenceDate to read it`,
        "occurrenceDate",
      );
    }
    const DAY = 86_400_000;
    const window = {
      start: new Date(target - DAY).toISOString(),
      end: new Date(target + DAY).toISOString(),
    };
    const hit = parseIcsEvents(data, window, this.timezone).find(
      (e) => e.uid === uid && e.occurrenceDate !== null && Date.parse(e.occurrenceDate) === target,
    );
    if (!hit) {
      throw new CalendarError(
        `Event "${uid}" has no occurrence at ${occurrenceDate} — occurrenceDate must be a value list_events returned for it`,
        ErrorCode.EVENT_NOT_FOUND,
        uid,
      );
    }
    return hit;
  }

  async getEvent(calendarId: string, uid: string, occurrenceDate?: string): Promise<EventFull> {
    return (await this.readEvent(calendarId, uid, occurrenceDate)).event;
  }

  /**
   * Reads events at their conventional URLs, many per request. What a request
   * does not answer is read one by one through getEvent, which also finds an
   * event stored under another name. tsdav rejects the whole answer when one
   * URL in it is missing, so that can be the whole batch.
   */
  async getEvents(calendarId: string, uids: string[]): Promise<Map<string, EventFull>> {
    const found = new Map<string, EventFull>();
    for (let i = 0; i < uids.length; i += EVENTS_PER_READ) {
      const batch = uids.slice(i, i + EVENTS_PER_READ);
      try {
        await this.readBatch(calendarId, batch, found);
      } catch {
        // Read one by one below.
      }
      for (const uid of batch) {
        if (found.has(uid)) continue;
        try {
          found.set(uid, await this.getEvent(calendarId, uid));
        } catch {
          // Left out: the caller sees which ones are missing.
        }
      }
    }
    return found;
  }

  private async readBatch(
    calendarId: string,
    uids: string[],
    found: Map<string, EventFull>,
  ): Promise<void> {
    const { account, calendarName } = this.resolveAccount(calendarId);
    const client = await this.getClient(account);
    const calendar = await this.findCalendar(client, calendarName, account.id);
    const objectUrls = uids
      .map((uid) => buildCanonicalHref((calendar as { url: string }).url, uid))
      .filter((url) => url !== null);
    const wanted = new Set(uids);
    for (const obj of await client.fetchCalendarObjects({ calendar, objectUrls })) {
      if (!obj.data) continue;
      // The first of a UID, as readEvent takes: a series comes with its overrides.
      const event = parseIcsEvents(obj.data, undefined, this.timezone).find((e) =>
        wanted.has(e.uid),
      );
      if (!event) continue;
      setCachedObject(calendarId, event.uid, { url: obj.url, etag: obj.etag });
      found.set(event.uid, this.toEventFull(event, calendarId));
    }
  }

  async getEventWithMeta(
    calendarId: string,
    uid: string,
  ): Promise<{ event: EventFull; meta: CalendarObjectMeta }> {
    return this.readEvent(calendarId, uid);
  }

  async createEvent(calendarId: string, icalString: string, uid: string): Promise<EventFull> {
    const { account, calendarName } = this.resolveAccount(calendarId);

    try {
      const client = await this.getClient(account);
      const calendar = await this.findCalendar(client, calendarName, account.id);
      const filename = `${uid}.ics`;
      const response = await client.createCalendarObject({
        calendar,
        iCalString: icalString,
        filename,
      });
      if (!(response as any).ok) {
        throw new CalendarError(
          `Failed to create event: ${(response as any).status} ${(response as any).statusText}`,
          ErrorCode.WRITE_FAILED,
          uid,
        );
      }

      // Cache the object URL for fast UID lookup by subsequent get/update/delete.
      // tsdav composes the URL as new URL(filename, calendar.url).href, so we can
      // derive it locally without a re-fetch. ETag is best-effort from the response.
      try {
        const objectUrl = new URL(filename, (calendar as { url: string }).url).href;
        const etag = (response as unknown as Response).headers?.get?.("etag") ?? undefined;
        setCachedObject(calendarId, uid, { url: objectUrl, etag: etag ?? undefined });
      } catch {
        // Cache write failures are non-fatal
      }

      const parsed = parseIcsEvents(icalString, undefined, this.timezone);
      const event = parsed.find((e) => e.uid === uid);
      if (!event) {
        throw new CalendarError(`Event "${uid}" not found in ICS`, ErrorCode.EVENT_NOT_FOUND, uid);
      }

      return this.toEventFull(event, calendarId);
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      this.calendarsCache.delete(account.id);
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async updateEvent(
    calendarId: string,
    uid: string,
    icalString: string,
    meta?: CalendarObjectMeta,
  ): Promise<EventFull> {
    const { account, calendarName } = this.resolveAccount(calendarId);

    try {
      const client = await this.getClient(account);

      let url: string;
      let etag: string | undefined;
      if (meta?.url) {
        url = meta.url;
        etag = meta.etag;
      } else {
        const calendar = await this.findCalendar(client, calendarName, account.id);
        const obj = await this.findCalendarObject(client, calendar, uid, calendarId);
        url = obj.url;
        etag = obj.etag;
      }

      let response = await client.updateCalendarObject({
        calendarObject: { url, etag, data: icalString },
      });

      // On 412 Precondition Failed, the server's etag has changed between our read
      // and our PUT. This can happen from server-side ICS normalization, concurrent
      // edits, or weak/strong etag drift. Refetch the current etag and retry once.
      if ((response as any).status === 412) {
        const calendar = await this.findCalendar(client, calendarName, account.id);
        const obj = await this.findCalendarObject(client, calendar, uid, calendarId);
        url = obj.url;
        etag = obj.etag;
        response = await client.updateCalendarObject({
          calendarObject: { url, etag, data: icalString },
        });
      }

      if (!(response as any).ok) {
        throw new CalendarError(
          `Failed to update event: ${(response as any).status} ${(response as any).statusText}`,
          ErrorCode.WRITE_FAILED,
          uid,
        );
      }

      const parsed = parseIcsEvents(icalString, undefined, this.timezone);
      const event = parsed.find((e) => e.uid === uid);
      if (!event) {
        throw new CalendarError(`Event "${uid}" not found in ICS`, ErrorCode.EVENT_NOT_FOUND, uid);
      }

      return this.toEventFull(event, calendarId);
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      this.calendarsCache.delete(account.id);
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async moveEvent(
    calendarId: string,
    uid: string,
    targetCalendarId: string,
    meta?: CalendarObjectMeta,
  ): Promise<EventFull> {
    const { account, calendarName } = this.resolveAccount(calendarId);
    const target = this.resolveAccount(targetCalendarId);

    if (account.id !== target.account.id) {
      throw new CalendarError(
        "Moving events across providers/accounts is not supported",
        ErrorCode.WRITE_FAILED,
        uid,
      );
    }

    try {
      const client = await this.getClient(account);

      let url: string;
      let etag: string | undefined;
      if (meta?.url) {
        url = meta.url;
        etag = meta.etag;
      } else {
        const calendar = await this.findCalendar(client, calendarName, account.id);
        const obj = await this.findCalendarObject(client, calendar, uid, calendarId);
        url = obj.url;
        etag = obj.etag;
      }

      const targetCalendar = await this.findCalendar(client, target.calendarName, account.id);
      const sourceFilename = new URL(url).pathname.split("/").pop();
      if (!sourceFilename) {
        throw new CalendarError(
          `Failed to derive calendar object filename for event "${uid}"`,
          ErrorCode.WRITE_FAILED,
          uid,
        );
      }

      const targetCalendarUrl = new URL(targetCalendar.url, account.url).toString();
      const destination = new URL(sourceFilename, targetCalendarUrl).toString();

      const performMove = async (currentUrl: string, currentEtag?: string): Promise<Response> => {
        const headers: Record<string, string> = {
          Authorization: `Basic ${Buffer.from(`${account.username}:${account.password}`).toString("base64")}`,
          Destination: destination,
          Overwrite: "F",
        };
        if (currentEtag) {
          headers["If-Match"] = currentEtag;
        }
        return fetch(currentUrl, {
          method: "MOVE",
          headers,
        });
      };

      let response = await performMove(url, etag);

      if (response.status === 412) {
        const calendar = await this.findCalendar(client, calendarName, account.id);
        const obj = await this.findCalendarObject(client, calendar, uid, calendarId);
        url = obj.url;
        etag = obj.etag;
        response = await performMove(url, etag);
      }

      if (!response.ok) {
        throw new CalendarError(
          `Failed to move event: ${response.status} ${response.statusText}`,
          ErrorCode.WRITE_FAILED,
          uid,
        );
      }

      deleteCachedObject(calendarId, uid);
      try {
        const relative = new URL(destination).pathname;
        setCachedObject(targetCalendarId, uid, {
          url: relative || destination,
        });
      } catch {
        setCachedObject(targetCalendarId, uid, { url: destination });
      }

      return await this.getEvent(targetCalendarId, uid);
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      this.calendarsCache.delete(account.id);
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async deleteEvent(calendarId: string, uid: string, meta?: CalendarObjectMeta): Promise<void> {
    const { account, calendarName } = this.resolveAccount(calendarId);

    try {
      const client = await this.getClient(account);

      let url: string;
      let etag: string | undefined;
      if (meta?.url) {
        url = meta.url;
        etag = meta.etag;
      } else {
        const calendar = await this.findCalendar(client, calendarName, account.id);
        const obj = await this.findCalendarObject(client, calendar, uid, calendarId);
        url = obj.url;
        etag = obj.etag;
      }

      let response = await client.deleteCalendarObject({
        calendarObject: { url, etag },
      });

      // On 412 Precondition Failed, refetch the current etag and retry once.
      // Same rationale as updateEvent — server-side etag drift is common on some
      // CalDAV servers and a single stale read shouldn't hard-fail the operation.
      if ((response as any).status === 412) {
        const calendar = await this.findCalendar(client, calendarName, account.id);
        const obj = await this.findCalendarObject(client, calendar, uid, calendarId);
        url = obj.url;
        etag = obj.etag;
        response = await client.deleteCalendarObject({
          calendarObject: { url, etag },
        });
      }

      if (!(response as any).ok) {
        throw new CalendarError(
          `Failed to delete event: ${(response as any).status} ${(response as any).statusText}`,
          ErrorCode.WRITE_FAILED,
          uid,
        );
      }
      // Invalidate the URL cache for this UID now that the object is gone.
      deleteCachedObject(calendarId, uid);
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      this.calendarsCache.delete(account.id);
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async fetchRawCalendarObject(
    calendarId: string,
    uid: string,
  ): Promise<{ data: string; url: string; etag: string }> {
    const { account, calendarName } = this.resolveAccount(calendarId);
    try {
      const client = await this.getClient(account);
      const calendar = await this.findCalendar(client, calendarName, account.id);
      const obj = await this.findCalendarObject(client, calendar, uid, calendarId);
      if (!obj.data || !obj.etag) {
        throw new CalendarError(
          `Calendar object for "${uid}" has no data or etag`,
          ErrorCode.EVENT_NOT_FOUND,
          uid,
        );
      }
      return { data: obj.data, url: obj.url, etag: obj.etag };
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Fetches the events of one calendar in a range, reduced to what free/busy needs. */
  private async collectBusyCandidates(
    calendarId: string,
    start: string,
    end: string,
  ): Promise<BusyCandidate[]> {
    const out: BusyCandidate[] = [];
    try {
      const { account, calendarName } = this.resolveAccount(calendarId);
      const client = await this.getClient(account);
      const calendar = await this.findCalendar(client, calendarName, account.id);
      const wide = widened(start, end);
      const objects = await client.fetchCalendarObjects({
        calendar,
        timeRange: wide,
        expand: true,
      });

      for (const obj of objects) {
        if (!obj.data) continue;
        const parsed = parseIcsEvents(obj.data, wide, this.timezone);
        for (const event of parsed) {
          if (!this.overlaps(event, start, end)) continue;
          // An all-day event blocks its day where the user is, not the UTC
          // day it is anchored to (which ends at 6 PM in Chicago).
          const bound = (iso: string) => (event.allDay ? this.localMidnight(iso) : iso);
          out.push({
            start: bound(event.start),
            end: bound(event.end),
            status: event.status,
            availability: event.availability,
            allDay: event.allDay,
            calendarId: calendarId,
          });
        }
      }
    } catch (error) {
      if (error instanceof CalendarError) throw error;
      throw toPimError(error instanceof Error ? error : new Error(String(error)));
    }
    return out;
  }

  /**
   * Whether `event` falls in [start, end): an all-day event by its local day
   * (local midnight to local midnight), anything else by its instants. A
   * zero-length event counts when it starts in the range.
   */
  private overlaps(
    event: { start: string; end: string; allDay: boolean },
    start: string,
    end: string,
  ): boolean {
    const s = Date.parse(event.allDay ? this.localMidnight(event.start) : event.start);
    const e = Date.parse(event.allDay ? this.localMidnight(event.end) : event.end);
    const from = Date.parse(start);
    const to = Date.parse(end);
    return s < to && (e > from || (e === s && s >= from));
  }

  /**
   * Midnight in the configured zone of the date that `utcMidnight` (an
   * all-day anchor) names. It goes through parseInTimezone, so a midnight DST
   * skips still falls on that date.
   */
  private localMidnight(utcMidnight: string): string {
    return parseInTimezone(utcMidnight.slice(0, 10), this.timezone).toISOString();
  }

  /** Which candidates actually block time under the given options. */
  private static blocksTime(e: BusyCandidate, options: FreeBusyOptions): boolean {
    // Skip all-day events unless includeAllDayAsBusy
    if (e.allDay && !options.includeAllDayAsBusy) return false;
    // Skip free events
    if (e.availability === "free") return false;
    // Skip tentative when ignoreTentative
    if (options.ignoreTentative && e.status === "tentative") return false;
    // Everything else blocks
    return true;
  }

  /**
   * Asks the server for a calendar's busy periods with a `free-busy-query`
   * REPORT (RFC 4791 §7.10). The reply is `text/calendar` rather than a
   * multistatus document, so it goes through `fetch` directly instead of
   * tsdav, whose request helpers parse every reply as XML. Returns `null`
   * when the server declines — the report is optional for servers to
   * support, and SabreDAV-based ones (Nextcloud) only answer it on the
   * scheduling outbox — so the caller can fall back to computing.
   */
  private async fetchServerFreeBusy(
    account: CalDavAccount,
    calendarUrl: string,
    start: string,
    end: string,
    again: boolean,
  ): Promise<FreeBusyPeriod[] | null> {
    const stamp = (iso: string) =>
      `${new Date(iso).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
    const body = [
      `<?xml version="1.0" encoding="utf-8" ?>`,
      `<C:free-busy-query xmlns:C="urn:ietf:params:xml:ns:caldav">`,
      `<C:time-range start="${stamp(start)}" end="${stamp(end)}"/>`,
      `</C:free-busy-query>`,
    ].join("\n");
    try {
      const response = await fetch(new URL(calendarUrl, account.url).toString(), {
        method: "REPORT",
        headers: {
          Authorization: `Basic ${Buffer.from(`${account.username}:${account.password}`).toString("base64")}`,
          "Content-Type": "application/xml; charset=utf-8",
          // RFC 4791 §7.10: the report is applied to the collection itself,
          // with the time-range in the body as scope; Depth 0 is what the
          // §7.10.1 example sends and what is assumed when the header is absent.
          Depth: "0",
        },
        body,
      });
      if (!again && TOO_MANY.has(response.status)) throw new TooManyRequests();
      if (!response.ok) return null;
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("text/calendar")) return null;
      return parseIcsFreeBusy(await response.text());
    } catch (error) {
      if (error instanceof TooManyRequests) throw error;
      return null;
    }
  }

  /** One calendar's part of {@link getFreeBusy}, not yet clipped to the range. */
  private async calendarBusy(
    calendarId: string,
    start: string,
    end: string,
    options: FreeBusyOptions,
    again: boolean,
  ): Promise<{ source: FreeBusySource; busy: FreeBusyPeriod[] }> {
    const { account, calendarName } = this.resolveAccount(calendarId);
    const client = await this.getClient(account);
    const calendar = await this.findCalendar(client, calendarName, account.id);

    const fromServer = await this.fetchServerFreeBusy(
      account,
      (calendar as { url: string }).url,
      start,
      end,
      again,
    );
    if (fromServer !== null) {
      const busy = fromServer.filter((p) => !(options.ignoreTentative && p.type === "tentative"));
      return { source: "server", busy };
    }

    const candidates = await this.collectBusyCandidates(calendarId, start, end);
    const busy = candidates
      .filter((candidate) => CalDavService.blocksTime(candidate, options))
      .map(
        (candidate): FreeBusyPeriod => ({
          start: new Date(candidate.start).toISOString(),
          end: new Date(candidate.end).toISOString(),
          type: candidate.status === "tentative" ? "tentative" : "busy",
        }),
      );
    return { source: "computed", busy };
  }

  /**
   * Busy periods across `calendarIds` in [start, end): from the server's own
   * `free-busy-query` where it answers one, otherwise computed from the
   * expanded events the same way `findFreeSlots` does (#48). `sources` says
   * which path each calendar took, since the two can differ on all-day and
   * transparent events, which are the server's call on its path and the
   * options' on ours.
   */
  async getFreeBusy(
    calendarIds: string[],
    start: string,
    end: string,
    options: FreeBusyOptions = {},
  ): Promise<FreeBusyResult> {
    const answers = await this.perCalendar(calendarIds, (calendarId, again) =>
      this.calendarBusy(calendarId, start, end, options, again),
    );
    const sources: Record<string, FreeBusySource> = {};
    for (const [i, calendarId] of calendarIds.entries()) sources[calendarId] = answers[i].source;
    const busy = answers.flatMap((answer) => answer.busy);

    const rangeStart = new Date(start).toISOString();
    const rangeEnd = new Date(end).toISOString();
    const clipped = busy
      .map((p) => ({
        ...p,
        start: p.start < rangeStart ? rangeStart : p.start,
        end: p.end > rangeEnd ? rangeEnd : p.end,
      }))
      .filter((p) => p.start < p.end);
    return { busy: mergeFreeBusy(clipped), sources };
  }

  async findFreeSlots(
    calendarIds: string[],
    start: string,
    end: string,
    durationMinutes: number,
    options: FindFreeSlotsOptions = {},
  ): Promise<FreeSlot[]> {
    // 1. Fetch all events across specified calendars
    const included = calendarIds.filter((id) => !options.excludeCalendars?.includes(id));
    const candidates = await this.perCalendar(included, (calendarId) =>
      this.collectBusyCandidates(calendarId, start, end),
    );
    const allEvents = candidates.flat();

    // 2. Filter events — skip free, all-day (unless opted in), and optionally tentative
    const busyIntervals = allEvents.filter((e) => CalDavService.blocksTime(e, options));

    // 3. Merge overlapping busy intervals
    const sorted = busyIntervals
      .map((e) => ({
        start: new Date(e.start).getTime(),
        end: new Date(e.end).getTime(),
      }))
      .sort((a, b) => a.start - b.start);

    const merged: Array<{ start: number; end: number }> = [];
    for (const interval of sorted) {
      if (merged.length > 0 && interval.start <= merged[merged.length - 1].end) {
        merged[merged.length - 1].end = Math.max(merged[merged.length - 1].end, interval.end);
      } else {
        merged.push({ ...interval });
      }
    }

    // 4. Find gaps >= durationMinutes
    const rangeStart = new Date(start).getTime();
    const rangeEnd = new Date(end).getTime();
    const durationMs = durationMinutes * 60 * 1000;

    const freeSlots: FreeSlot[] = [];
    let cursor = rangeStart;

    for (const busy of merged) {
      if (busy.start > cursor) {
        const gapMs = busy.start - cursor;
        if (gapMs >= durationMs) {
          freeSlots.push({
            start: new Date(cursor).toISOString(),
            end: new Date(busy.start).toISOString(),
            duration: Math.round(gapMs / 60000),
          });
        }
      }
      cursor = Math.max(cursor, busy.end);
    }

    // Check final gap
    if (rangeEnd > cursor) {
      const gapMs = rangeEnd - cursor;
      if (gapMs >= durationMs) {
        freeSlots.push({
          start: new Date(cursor).toISOString(),
          end: new Date(rangeEnd).toISOString(),
          duration: Math.round(gapMs / 60000),
        });
      }
    }

    // 5. Split and sort by preferred hours
    if (options.preferredStart && options.preferredEnd) {
      const [prefStartH, prefStartM] = options.preferredStart.split(":").map(Number);
      const [prefEndH, prefEndM] = options.preferredEnd.split(":").map(Number);
      const prefStartMinutes = prefStartH * 60 + prefStartM;
      const prefEndMinutes = prefEndH * 60 + prefEndM;

      // Split slots at preferred-hour boundaries so they can be reordered
      const splitSlots: FreeSlot[] = [];
      for (const slot of freeSlots) {
        const slotStart = new Date(slot.start);
        const slotEnd = new Date(slot.end);

        // Compute preferred boundary timestamps for each day the slot spans,
        // in the configured timezone (DST-safe).
        const dayParts = getLocalDateParts(slotStart, this.timezone);

        const boundaries: number[] = [];
        // Check current day and next day in case slot spans midnight
        for (let d = 0; d <= 1; d++) {
          const prefS = zonedTimeToUtc(
            dayParts.year,
            dayParts.month,
            dayParts.day + d,
            prefStartH,
            prefStartM,
            this.timezone,
          );
          const prefE = zonedTimeToUtc(
            dayParts.year,
            dayParts.month,
            dayParts.day + d,
            prefEndH,
            prefEndM,
            this.timezone,
          );
          if (prefS.getTime() > slotStart.getTime() && prefS.getTime() < slotEnd.getTime()) {
            boundaries.push(prefS.getTime());
          }
          if (prefE.getTime() > slotStart.getTime() && prefE.getTime() < slotEnd.getTime()) {
            boundaries.push(prefE.getTime());
          }
        }

        boundaries.sort((a, b) => a - b);

        // Split the slot at boundaries
        let splitCursor = slotStart.getTime();
        for (const boundary of boundaries) {
          if (boundary > splitCursor) {
            const dur = Math.round((boundary - splitCursor) / 60000);
            if (dur >= durationMinutes) {
              splitSlots.push({
                start: new Date(splitCursor).toISOString(),
                end: new Date(boundary).toISOString(),
                duration: dur,
              });
            }
            splitCursor = boundary;
          }
        }
        // Remainder
        if (slotEnd.getTime() > splitCursor) {
          const dur = Math.round((slotEnd.getTime() - splitCursor) / 60000);
          if (dur >= durationMinutes) {
            splitSlots.push({
              start: new Date(splitCursor).toISOString(),
              end: new Date(slotEnd.getTime()).toISOString(),
              duration: dur,
            });
          }
        }
      }

      // Sort: preferred-hours slots first, then chronologically
      const dtf = new Intl.DateTimeFormat("en-US", {
        timeZone: this.timezone,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      const localMinutes = (d: Date): number => {
        const parts: Record<string, string> = {};
        for (const p of dtf.formatToParts(d)) parts[p.type] = p.value;
        return (parts.hour === "24" ? 0 : Number(parts.hour)) * 60 + Number(parts.minute);
      };

      // Work out each slot's place once, not again for every comparison.
      const ranked = splitSlots.map((slot) => {
        const at = new Date(slot.start);
        const minutes = localMinutes(at);
        const preferred = minutes >= prefStartMinutes && minutes < prefEndMinutes;
        return { slot, at: at.getTime(), preferred };
      });
      ranked.sort((a, b) => Number(b.preferred) - Number(a.preferred) || a.at - b.at);

      return this.formatSlots(ranked.map((r) => r.slot));
    }

    return this.formatSlots(freeSlots);
  }

  private toEventFull(event: ParsedEvent, calendarId: string): EventFull {
    return {
      uid: event.uid,
      calendarId: calendarId,
      title: event.title,
      start: event.start,
      end: event.end,
      allDay: event.allDay,
      timeZone: event.timeZone,
      location: event.location,
      status: event.status,
      isRecurring: event.isRecurring,
      occurrenceDate: event.occurrenceDate,
      occurrenceAllDay: event.occurrenceAllDay,
      description: event.description,
      url: event.url,
      availability: event.availability,
      attendees: event.attendees,
      organizer: event.organizer,
      recurrenceRule: event.recurrenceRule,
      created: event.created,
      lastModified: event.lastModified,
      alarms: event.alarms,
      categories: event.categories,
      geo: event.geo,
    };
  }

  private formatSlots(slots: FreeSlot[]): FreeSlot[] {
    return slots.map((s) => ({
      start: formatInTimezone(s.start, this.timezone),
      end: formatInTimezone(s.end, this.timezone),
      duration: s.duration,
    }));
  }
}
