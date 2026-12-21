/**
 * Events as a person recognises them, for confirmation questions (#198).
 *
 * A confirmation that names an event by its UID ("Delete event
 * 2goa17124q10ibl5ohsb73hve7@google.com?") cannot be answered: the user has
 * never seen that string. These helpers name it by title, time, recurrence and
 * organizer instead.
 */
import { promptText } from "@miguelarios/pim-core/mcp";
import { isDateOnly } from "./localDate.js";
import type { EventFull } from "./providers/types.js";

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A plain date as a UTC midnight, so formatting it in UTC keeps the day. */
function dateOnlyInstant(value: string): Date | undefined {
  const m = DATE_ONLY.exec(value.trim());
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : undefined;
}

function usable(timezone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return timezone;
  } catch {
    return "UTC";
  }
}

/** "Fri, Dec 19, 2026" for a plain date or an instant. */
export function friendlyDate(value: string, timezone: string): string {
  const day = dateOnlyInstant(value);
  const instant = day ?? new Date(value);
  if (Number.isNaN(instant.getTime())) return promptText(value);
  return new Intl.DateTimeFormat("en-US", {
    timeZone: day ? "UTC" : usable(timezone),
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(instant);
}

/** "11:00 AM" in `timezone`. */
function friendlyTime(value: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: usable(timezone),
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(value));
}

/**
 * An occurrence's start: "Fri, Dec 19, 2026" for a plain date,
 * "Fri, Dec 19, 2026, 11:00 AM" for a time.
 */
export function friendlyInstant(value: string, timezone: string): string {
  if (isDateOnly(value) || Number.isNaN(Date.parse(value))) return friendlyDate(value, timezone);
  return `${friendlyDate(value, timezone)}, ${friendlyTime(value, timezone)}`;
}

const FREQUENCY: Record<string, [single: string, unit: string]> = {
  DAILY: ["daily", "days"],
  WEEKLY: ["weekly", "weeks"],
  MONTHLY: ["monthly", "months"],
  YEARLY: ["yearly", "years"],
};

/** "repeats monthly", "repeats every 2 weeks"; "repeats" for rules it can't read. */
export function friendlyRecurrence(rule: string | null): string {
  const parts = new Map(
    (rule ?? "")
      .replace(/^RRULE:/i, "")
      .split(";")
      .map((p) => p.split("=") as [string, string])
      .map(([k, v]) => [k?.toUpperCase(), v] as const),
  );
  const freq = FREQUENCY[parts.get("FREQ")?.toUpperCase() ?? ""];
  if (!freq) return "repeats";
  const interval = Number(parts.get("INTERVAL") ?? "1");
  return interval > 1 ? `repeats every ${interval} ${freq[1]}` : `repeats ${freq[0]}`;
}

/** Whether `value` is a plain date or an instant `Date` can read. */
function readable(value: string | undefined): value is string {
  return typeof value === "string" && (isDateOnly(value) || !Number.isNaN(Date.parse(value)));
}

/**
 * An all-day value's calendar day. The parser writes VALUE=DATE as UTC
 * midnight ("2026-07-01T00:00:00.000Z"), so the day is the UTC date; reading
 * it in the server's zone would put it a day early anywhere west of UTC.
 */
function allDayOf(value: string): string | undefined {
  return /^\d{4}-\d{2}-\d{2}/.exec(value.trim())?.[0];
}

/** When the event happens, as one phrase; undefined when its times can't be read. */
function friendlyWhen(event: EventFull, timezone: string): string | undefined {
  if (event.allDay) {
    const firstDay = allDayOf(event.start ?? "");
    if (!firstDay) return undefined;
    const start = friendlyDate(firstDay, timezone);
    // An all-day DTEND is exclusive: the event's last day is the one before it.
    const first = dateOnlyInstant(firstDay);
    const end = dateOnlyInstant(allDayOf(event.end ?? "") ?? "");
    if (end && first && end.getTime() - first.getTime() > 86_400_000) {
      const last = new Date(end.getTime() - 86_400_000).toISOString().slice(0, 10);
      return `${start} to ${friendlyDate(last, timezone)}, all day`;
    }
    return `${start}, all day`;
  }
  if (!readable(event.start)) return undefined;
  if (isDateOnly(event.start)) return friendlyDate(event.start, timezone);
  const startDay = friendlyDate(event.start, timezone);
  if (!readable(event.end)) return `${startDay}, ${friendlyTime(event.start, timezone)}`;
  const endDay = friendlyDate(event.end, timezone);
  if (endDay !== startDay && !event.isRecurring) {
    // Spans midnight: name both days, or a Fri–Mon event reads as a few hours.
    return `${startDay}, ${friendlyTime(event.start, timezone)} to ${endDay}, ${friendlyTime(event.end, timezone)}`;
  }
  const range = `${friendlyTime(event.start, timezone)}–${friendlyTime(event.end, timezone)}`;
  if (event.isRecurring) return `${range}, first on ${startDay}`;
  return `${startDay}, ${range}`;
}

/** The event's title, quoted and safe to put inside a question. */
export function quotedTitle(event: EventFull): string {
  return event.title ? `"${promptText(event.title)}"` : "the untitled event";
}

/**
 * `"Chisme" (repeats monthly, 11:00 AM–11:30 AM, first on Fri, Mar 14, 2025,
 * organized by Kathy)`. The organizer is named only when it is someone other
 * than `accountEmail`, since that is when deleting it removes someone else's
 * invitation rather than the user's own event.
 */
export function describeEvent(event: EventFull, timezone: string, accountEmail?: string): string {
  const details: string[] = [];
  if (event.isRecurring) details.push(friendlyRecurrence(event.recurrenceRule));
  const when = friendlyWhen(event, timezone);
  if (when) details.push(when);
  const organizer = event.organizer;
  if (organizer && organizer.email.toLowerCase() !== accountEmail?.toLowerCase()) {
    details.push(`organized by ${promptText(organizer.name || organizer.email)}`);
  }
  return details.length > 0 ? `${quotedTitle(event)} (${details.join(", ")})` : quotedTitle(event);
}

/** "Calendar" for "mailbox/Calendar": the part a person named. */
export function calendarName(calendarId: string): string {
  const slash = calendarId.indexOf("/");
  return promptText(slash === -1 ? calendarId : calendarId.slice(slash + 1));
}
