// packages/core/src/ics/intl-zones.ts
//
// VTIMEZONE definitions derived from the runtime's own IANA data, through
// Intl. They replace a bundled copy of the rules that went stale: where the
// two disagreed, an event was written an hour off for every client reading it
// with current data (#177). Node's ICU data is what `TZ`, `formatInTimezone`
// and every caller already use, so writing with it keeps them in step.

const MINUTE = 60_000;
const DAY = 86_400_000;
/** Scan window. Transitions before it are not needed; after it, rules repeat. */
const START_YEAR = 1970;
const END_YEAR = 2050;
/**
 * Sampling step. A change and its reversal both inside one step would be
 * missed; IANA has none that short in the window.
 */
const STEP = 3 * DAY;
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;

interface Transition {
  /** First UTC instant (ms) of the new offset. */
  at: number;
  /** Offsets in minutes east of UTC. */
  from: number;
  to: number;
}

/**
 * The IANA name `tzid` as Intl knows it, or null. Intl matches names without
 * regard to case, but other readers look a TZID up exactly, so a name whose
 * segments don't start the way IANA's do ("europe/london") is refused, as are
 * offset strings ("+05:00"), which Intl accepts but are not zone names.
 */
export function intlTimezone(tzid: string): Intl.DateTimeFormat | null {
  if (!/^[A-Z][^/]*(\/[A-Z][^/]*)*$/.test(tzid)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: tzid,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
  } catch {
    return null;
  }
}

function offsetAt(fmt: Intl.DateTimeFormat, ms: number): number {
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(ms)) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  const local = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return Math.round((local - Math.floor(ms / MINUTE) * MINUTE) / MINUTE);
}

function transitions(fmt: Intl.DateTimeFormat, start: number, end: number): Transition[] {
  const found: Transition[] = [];
  let prevMs = start;
  let prev = offsetAt(fmt, start);
  for (let ms = start + STEP; ms <= end; ms += STEP) {
    const off = offsetAt(fmt, ms);
    if (off === prev) {
      prevMs = ms;
      continue;
    }
    // Narrow to the first minute with a new offset.
    let lo = prevMs;
    let hi = ms;
    while (hi - lo > MINUTE) {
      const mid = lo + Math.floor((hi - lo) / (2 * MINUTE)) * MINUTE;
      if (offsetAt(fmt, mid) === prev) lo = mid;
      else hi = mid;
    }
    found.push({ at: hi, from: prev, to: offsetAt(fmt, hi) });
    prevMs = ms;
    prev = off;
  }
  return found;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** ms as an iCalendar DATE-TIME, read as UTC wall clock. */
function stamp(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00`;
}

function utcOffset(minutes: number): string {
  const abs = Math.abs(minutes);
  return `${minutes < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
}

interface Run {
  key: string;
  first: Transition;
  last: Transition;
  lastYear: number;
  /** Rule forms every transition in the run fits: "2SU", "-1SU", "SU>=2", "BYMONTHDAY=21". */
  forms: Set<string>;
  count: number;
  kind: "DAYLIGHT" | "STANDARD";
}

/** The yearly rules a transition's local (pre-change) wall time fits. */
function ruleForms(local: Date): Set<string> {
  const day = local.getUTCDate();
  const wd = WEEKDAYS[local.getUTCDay()];
  const daysInMonth = new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 0),
  ).getUTCDate();
  const forms = new Set([`${Math.ceil(day / 7)}${wd}`, `BYMONTHDAY=${day}`]);
  if (day + 7 > daysInMonth) forms.add(`-1${wd}`);
  // "First Sunday on or after the 2nd" (America/Santiago), "Friday before
  // the last Sunday" (Asia/Jerusalem): the weekday on one of seven
  // consecutive days, all within the month (February counted as 28 days).
  const monthLength = Math.min(daysInMonth, local.getUTCMonth() === 1 ? 28 : 31);
  for (let from = Math.max(1, day - 6); from <= Math.min(day, monthLength - 6); from++) {
    forms.add(`${wd}>=${from}`);
  }
  return forms;
}

function rruleFor(month: number, forms: Set<string>): string {
  const all = [...forms];
  const pick =
    all.find((f) => /^[1-4][A-Z]{2}$/.test(f)) ??
    all.find((f) => f.startsWith("-1")) ??
    all.find((f) => f.includes(">=")) ??
    all[0];
  const onOrAfter = /^([A-Z]{2})>=(\d+)$/.exec(pick);
  if (onOrAfter) {
    const from = Number(onOrAfter[2]);
    const days = Array.from({ length: 7 }, (_, k) => from + k).join(",");
    return `FREQ=YEARLY;BYMONTH=${month};BYDAY=${onOrAfter[1]};BYMONTHDAY=${days}`;
  }
  const by = pick.startsWith("BYMONTHDAY=") ? pick : `BYDAY=${pick}`;
  return `FREQ=YEARLY;BYMONTH=${month};${by}`;
}

/**
 * A VTIMEZONE for `tzid` built from Intl's offsets, or null when Intl doesn't
 * know the name. Every change from 1970 on is found by sampling, then grouped:
 * changes that recur on the same yearly rule (second Sunday of March at 02:00)
 * become one observance with an RRULE, left open-ended when it is still in
 * force at the end of the scan; the rest are single observances.
 *
 * Past 2050 only those open-ended rules apply. A zone whose future changes
 * no RRULE expresses (Africa/Cairo's "day after the last Thursday", which can
 * fall in November; the Ramadan-dependent rules of Asia/Gaza and Asia/Hebron)
 * can be off there.
 */
export function intlVtimezone(tzid: string): string | null {
  const fmt = intlTimezone(tzid);
  if (!fmt) return null;
  const start = Date.UTC(START_YEAR, 0, 1);
  const end = Date.UTC(END_YEAR, 0, 1);
  // A year past the window, only so the last changes in it can see whether
  // they are reversed (DAYLIGHT) or not: without it, a southern-hemisphere
  // DST start in late 2049 looks permanent and its rule would end there.
  const lookahead = transitions(fmt, start, Date.UTC(END_YEAR + 1, 0, 1));
  const list = lookahead.filter((t) => t.at < end);
  const initial = offsetAt(fmt, start);

  const done: Run[] = [];
  const open = new Map<string, Run>();
  list.forEach((t, i) => {
    const next = lookahead[i + 1];
    // DAYLIGHT only for a change that is reversed within a year; a permanent
    // move (America/Vancouver's to −07:00) is a new STANDARD time.
    const kind =
      t.to > t.from && next && next.to < t.to && next.at - t.at < 366 * DAY
        ? "DAYLIGHT"
        : "STANDARD";
    const local = new Date(t.at + t.from * MINUTE);
    const year = local.getUTCFullYear();
    const key = [
      kind,
      t.from,
      t.to,
      local.getUTCMonth(),
      local.getUTCHours(),
      local.getUTCMinutes(),
    ].join("|");
    const forms = ruleForms(local);
    const run = open.get(key);
    if (run && run.lastYear === year - 1) {
      const kept = new Set([...run.forms].filter((f) => forms.has(f)));
      if (kept.size > 0) {
        run.forms = kept;
        run.last = t;
        run.lastYear = year;
        run.count++;
        return;
      }
    }
    if (run) done.push(run);
    open.set(key, { key, first: t, last: t, lastYear: year, forms, count: 1, kind });
  });
  done.push(...open.values());
  done.sort((a, b) => a.first.at - b.first.at);

  const lines = ["BEGIN:VTIMEZONE", `TZID:${tzid}`];
  lines.push(
    "BEGIN:STANDARD",
    `DTSTART:${stamp(start)}`,
    `TZOFFSETFROM:${utcOffset(initial)}`,
    `TZOFFSETTO:${utcOffset(initial)}`,
    "END:STANDARD",
  );
  for (const run of done) {
    const { first, last } = run;
    lines.push(
      `BEGIN:${run.kind}`,
      `DTSTART:${stamp(first.at + first.from * MINUTE)}`,
      `TZOFFSETFROM:${utcOffset(first.from)}`,
      `TZOFFSETTO:${utcOffset(first.to)}`,
    );
    if (run.count > 1) {
      const month = new Date(first.at + first.from * MINUTE).getUTCMonth() + 1;
      const until = run.lastYear >= END_YEAR - 1 ? "" : `;UNTIL=${stamp(last.at)}Z`;
      lines.push(`RRULE:${rruleFor(month, run.forms)}${until}`);
    }
    lines.push(`END:${run.kind}`);
  }
  lines.push("END:VTIMEZONE");
  return lines.join("\r\n");
}
