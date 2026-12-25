// packages/core/src/__tests__/ics/parse-events.unit.test.ts
import fs from "node:fs";
import path from "node:path";
import ICAL from "ical.js";
import { describe, expect, it, vi } from "vitest";
import "../../ics/_tz-init.js";
import { parseIcsEvents } from "../../ics/parse-events.js";

const FIXTURES = path.join(__dirname, "fixtures");

describe("parseIcsEvents — DST correctness (item 1)", () => {
  it("produces 09:00 wall-clock occurrences across the spring-forward boundary", () => {
    const ics = fs.readFileSync(path.join(FIXTURES, "dst_transition.ics"), "utf-8");
    // Range covers all 4 occurrences across DST.
    const result = parseIcsEvents(ics, {
      start: "2026-02-25T00:00:00Z",
      end: "2026-04-15T00:00:00Z",
    });
    expect(result.length).toBe(4);
    // US DST 2026 starts 2nd Sunday of March = Mar 8 at 02:00 local. The fixture
    // fires at 09:00 wall-clock weekly starting Mar 1, so:
    //   Mar 1 09:00 EST  (UTC-5) → 14:00 UTC  (pre-transition)
    //   Mar 8 09:00 EDT  (UTC-4) → 13:00 UTC  (DST already active by 09:00)
    //   Mar 15 09:00 EDT (UTC-4) → 13:00 UTC
    //   Mar 22 09:00 EDT (UTC-4) → 13:00 UTC
    // Wall-clock 09:00 is preserved across the boundary; the UTC offset shifts
    // by one hour, which is exactly the DST-correctness invariant we want.
    expect(result[0].start).toBe("2026-03-01T14:00:00.000Z");
    expect(result[1].start).toBe("2026-03-08T13:00:00.000Z");
    expect(result[2].start).toBe("2026-03-15T13:00:00.000Z");
    expect(result[3].start).toBe("2026-03-22T13:00:00.000Z");
  });
});

describe("parseIcsEvents — floating time (item 6)", () => {
  it("interprets floating DTSTART in the viewer timezone, not as UTC", () => {
    const ics = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//pim-core//test//EN\r\nBEGIN:VEVENT\r\nUID:floating-test@pim-core\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20260601T090000\r\nDTEND:20260601T100000\r\nSUMMARY:Floating-time event\r\nEND:VEVENT\r\nEND:VCALENDAR`;
    const result = parseIcsEvents(ics, undefined, "America/Chicago");
    // 9am Chicago in June (CDT, UTC-5) → 14:00 UTC, NOT 09:00 UTC.
    expect(result[0].start).toBe("2026-06-01T14:00:00.000Z");
  });
});

describe("parseIcsEvents — multiple RRULEs (item 5)", () => {
  it("expands occurrences from all RRULEs in a VEVENT, not just the first", () => {
    const ics = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//pim-core//test//EN\r\nBEGIN:VEVENT\r\nUID:multi-rrule-test@pim-core\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20260101T090000Z\r\nDTEND:20260101T100000Z\r\nSUMMARY:Multi-RRULE\r\nRRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3\r\nRRULE:FREQ=WEEKLY;BYDAY=FR;COUNT=3\r\nEND:VEVENT\r\nEND:VCALENDAR`;
    const result = parseIcsEvents(ics, {
      start: "2026-01-01T00:00:00Z",
      end: "2026-02-01T00:00:00Z",
    });
    expect(result.length).toBe(6); // 3 Mondays + 3 Fridays
  });
});

describe("parseIcsEvents — week-duration alarm trigger (RFC 5545 §3.3.6)", () => {
  it("decodes -P1W into -604800 seconds, not 0", () => {
    const ics = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//pim-core//test//EN\r\nBEGIN:VEVENT\r\nUID:week-trigger@pim-core\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20260601T090000Z\r\nDTEND:20260601T100000Z\r\nSUMMARY:Event with week-before alarm\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Reminder\r\nTRIGGER:-P1W\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR`;
    const result = parseIcsEvents(ics);
    expect(result[0].alarms.length).toBe(1);
    expect(result[0].alarms[0]).toEqual({
      type: "relative",
      trigger: -604800,
      triggerHuman: "7 days before",
    });
  });
});

describe("recurrence of a stored object read without a range (#99 review)", () => {
  const cal = (...vevents: string[]) =>
    ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", ...vevents, "END:VCALENDAR"].join(
      "\r\n",
    );
  const MASTER = [
    "BEGIN:VEVENT",
    "UID:s1@example.com",
    "DTSTAMP:20261018T000000Z",
    "DTSTART:20261019T140000Z",
    "DTEND:20261019T143000Z",
    "RRULE:FREQ=DAILY;COUNT=3",
    "SUMMARY:Series",
    "END:VEVENT",
  ].join("\r\n");
  const OVERRIDE = [
    "BEGIN:VEVENT",
    "UID:s1@example.com",
    "DTSTAMP:20261018T000000Z",
    "RECURRENCE-ID:20261020T140000Z",
    "DTSTART:20261020T160000Z",
    "DTEND:20261020T163000Z",
    "SUMMARY:Moved",
    "END:VEVENT",
  ].join("\r\n");

  it("treats an override stored without its master as a one-off, not a series it cannot edit", () => {
    // Being invited to one occurrence of someone else's series stores exactly this.
    // Calling it recurring sent delete_event span=this down the ungated path.
    const [only] = parseIcsEvents(cal(OVERRIDE));
    expect(only.isRecurring).toBe(false);
    expect(only.occurrenceDate).toBe("2026-10-20T14:00:00.000Z");
  });

  it("still calls the same instance recurring when it comes from a ranged (expanded) listing", () => {
    const [only] = parseIcsEvents(cal(OVERRIDE), {
      start: "2026-10-19T00:00:00Z",
      end: "2026-10-22T00:00:00Z",
    });
    expect(only.isRecurring).toBe(true);
  });

  it("gives an override stored next to its master the master's rule", () => {
    const events = parseIcsEvents(cal(MASTER, OVERRIDE));
    const moved = events.find((e) => e.title === "Moved");
    expect(moved).toMatchObject({ isRecurring: true, recurrenceRule: "FREQ=DAILY;COUNT=3" });
  });

  it("calls an RDATE-only master recurring with or without a range", () => {
    const rdateOnly = MASTER.replace(
      "RRULE:FREQ=DAILY;COUNT=3",
      "RDATE:20261021T140000Z,20261023T140000Z",
    );
    expect(parseIcsEvents(cal(rdateOnly))[0].isRecurring).toBe(true);
    const ranged = parseIcsEvents(cal(rdateOnly), {
      start: "2026-10-18T00:00:00Z",
      end: "2026-10-25T00:00:00Z",
    });
    expect(ranged.every((e) => e.isRecurring)).toBe(true);
  });
});

describe("parseIcsEvents — timeZone of DTSTART", () => {
  const wrap = (body: string) =>
    `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//pim-core//test//EN\r\nBEGIN:VEVENT\r\nUID:tz@pim-core\r\nDTSTAMP:20260101T000000Z\r\n${body}\r\nSUMMARY:tz\r\nEND:VEVENT\r\nEND:VCALENDAR`;

  it("reports the TZID an event was written in", () => {
    const ics = wrap(
      "DTSTART;TZID=America/Chicago:20261116T083000\r\nDTEND;TZID=America/Chicago:20261116T093000",
    );
    const [event] = parseIcsEvents(ics);
    expect(event.timeZone).toBe("America/Chicago");
    expect(event.start).toBe("2026-11-16T14:30:00.000Z");
  });

  it("reports UTC for a Z time", () => {
    const [event] = parseIcsEvents(wrap("DTSTART:20261116T143000Z\r\nDTEND:20261116T153000Z"));
    expect(event.timeZone).toBe("UTC");
  });

  it("reports null for a floating time and for an all-day event", () => {
    const [floating] = parseIcsEvents(wrap("DTSTART:20261116T083000\r\nDTEND:20261116T093000"));
    expect(floating.timeZone).toBeNull();
    const [allDay] = parseIcsEvents(
      wrap("DTSTART;VALUE=DATE:20261116\r\nDTEND;VALUE=DATE:20261117"),
    );
    expect(allDay.timeZone).toBeNull();
  });

  it("keeps a TZID the runtime does not know", () => {
    const ics = wrap(
      "DTSTART;TZID=Custom/Nowhere:20261116T083000\r\nDTEND;TZID=Custom/Nowhere:20261116T093000",
    );
    expect(parseIcsEvents(ics)[0].timeZone).toBe("Custom/Nowhere");
  });

  it("reports the TZID on every expanded occurrence", () => {
    const ics = wrap(
      "DTSTART;TZID=America/Chicago:20261102T083000\r\nDTEND;TZID=America/Chicago:20261102T093000\r\nRRULE:FREQ=WEEKLY;COUNT=3",
    );
    const result = parseIcsEvents(ics, {
      start: "2026-11-01T00:00:00Z",
      end: "2026-12-01T00:00:00Z",
    });
    expect(result.map((e) => e.timeZone)).toEqual([
      "America/Chicago",
      "America/Chicago",
      "America/Chicago",
    ]);
  });
});

describe("parseIcsEvents — occurrenceAllDay", () => {
  // An all-day daily series whose Nov 17 occurrence was moved to a timed slot.
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//pim-core//test//EN",
    "BEGIN:VEVENT",
    "UID:allday-series@pim-core",
    "DTSTAMP:20260101T000000Z",
    "DTSTART;VALUE=DATE:20261116",
    "DTEND;VALUE=DATE:20261117",
    "RRULE:FREQ=DAILY;COUNT=3",
    "SUMMARY:Series",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:allday-series@pim-core",
    "DTSTAMP:20260101T000000Z",
    "RECURRENCE-ID;VALUE=DATE:20261117",
    "DTSTART:20261117T150000Z",
    "DTEND:20261117T160000Z",
    "SUMMARY:Moved",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  it("follows the RECURRENCE-ID, not the occurrence, when expanding", () => {
    const result = parseIcsEvents(ics, {
      start: "2026-11-15T00:00:00Z",
      end: "2026-11-20T00:00:00Z",
    });
    expect(result.map((e) => [e.allDay, e.occurrenceAllDay])).toEqual([
      [true, true],
      [false, true],
      [true, true],
    ]);
  });

  it("follows the RECURRENCE-ID on an override read without a range", () => {
    const override = parseIcsEvents(ics).find((e) => e.title === "Moved");
    expect(override?.occurrenceAllDay).toBe(true);
    expect(override?.allDay).toBe(false);
  });

  it("is false for a one-off", () => {
    const oneOff = ics.replace("RRULE:FREQ=DAILY;COUNT=3\r\n", "");
    const master = parseIcsEvents(oneOff).find((e) => e.title === "Series");
    expect(master?.occurrenceAllDay).toBe(false);
  });
});

describe("parseIcsEvents — a series that started long before the range (#229)", () => {
  const range = { start: "2026-03-05T00:00:00Z", end: "2026-03-20T00:00:00Z" };
  const exdates = (...days: string[]) => days.map((d) => `EXDATE;TZID=America/Chicago:${d}T013000`);

  /** Lists the range and counts how many occurrences ical.js stepped through. */
  function list(
    rrule: string,
    lines: string[] = [],
    dtstart = ";TZID=America/Chicago:20160104T013000",
  ) {
    const next = vi.spyOn(ICAL.RecurExpansion.prototype, "next");
    try {
      const ics = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:old",
        `DTSTART${dtstart}`,
        `RRULE:${rrule}`,
        ...lines,
        "SUMMARY:Old",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:old",
        "RECURRENCE-ID;TZID=America/Chicago:20260309T013000",
        "DTSTART;TZID=America/Chicago:20260309T150000",
        "SUMMARY:Moved",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");
      const events = parseIcsEvents(ics, range).map((e) => ({ ...e, recurrenceRule: null }));
      return { events, steps: next.mock.calls.length };
    } finally {
      next.mockRestore();
    }
  }

  // COUNT makes the same rule run from DTSTART, so it says what to expect.
  const counted = (rrule: string) => `${rrule};COUNT=100000`;

  it.each<[string, string, string[]?, string?]>([
    ["daily", "FREQ=DAILY"],
    ["every third day", "FREQ=DAILY;INTERVAL=3"],
    ["daily on some weekdays", "FREQ=DAILY;BYDAY=TU,SA"],
    ["weekly", "FREQ=WEEKLY"],
    ["weekly on days other than DTSTART's", "FREQ=WEEKLY;BYDAY=SU,WE"],
    ["every other week, weeks starting Sunday", "FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=SU,MO,FR"],
    ["all-day", "FREQ=DAILY;INTERVAL=2", [], ";VALUE=DATE:20160104"],
    ["floating", "FREQ=DAILY", [], ":20160104T013000"],
    ["UTC", "FREQ=WEEKLY;BYDAY=MO,TH", [], ":20160104T233000Z"],
    [
      "old and recent EXDATEs",
      "FREQ=DAILY",
      exdates("20170101", "20260226", "20260304", "20260310"),
    ],
    ["a date-only EXDATE", "FREQ=DAILY", ["EXDATE;VALUE=DATE:20260310"]],
    // ical.js passes one EXDATE per occurrence, so it is still behind at the 9th and keeps it.
    [
      "more EXDATEs than ical.js gets past in time",
      "FREQ=WEEKLY",
      exdates("20260225", "20260226", "20260227", "20260228", "20260301", "20260303", "20260309"),
    ],
  ])(
    "lists the same occurrences without stepping through the past: %s",
    (_, rrule, lines, start) => {
      const actual = list(rrule, lines, start);
      const expected = list(counted(rrule), lines, start);
      expect(actual.events).toEqual(expected.events);
      expect(actual.events.length).toBeGreaterThan(0);
      expect(actual.steps).toBeLessThan(100);
      expect(expected.steps).toBeGreaterThan(100);
    },
  );

  it("skips the past of a series with a cancelled day every ten weeks", () => {
    const cancelled = Array.from({ length: 53 }, (_, i) =>
      new Date(Date.UTC(2016, 2, 14 + 70 * i)).toISOString().slice(0, 10).replaceAll("-", ""),
    );
    const actual = list("FREQ=DAILY", exdates(...cancelled));
    expect(actual.events).toEqual(list(counted("FREQ=DAILY"), exdates(...cancelled)).events);
    expect(actual.steps).toBeLessThan(200);
  });

  it("ends a series at its UNTIL, before or inside the range", () => {
    expect(list("FREQ=DAILY;UNTIL=20250101T000000Z")).toEqual({ events: [], steps: 1 });
    const ending = list("FREQ=DAILY;UNTIL=20260307T073000Z").events;
    expect(ending.map((e) => e.start)).toEqual([
      "2026-03-05T07:30:00.000Z",
      "2026-03-06T07:30:00.000Z",
      "2026-03-07T07:30:00.000Z",
    ]);
  });

  it.each([
    ["COUNT", "FREQ=DAILY;COUNT=3720", []],
    ["another BY part", "FREQ=DAILY;BYMONTH=3", []],
    ["RDATE", "FREQ=DAILY", ["RDATE;TZID=America/Chicago:20260310T120000"]],
    ["a second RRULE", "FREQ=DAILY", ["RRULE:FREQ=WEEKLY;BYDAY=TU"]],
  ])("steps from DTSTART when the rule has %s", (_, rrule, lines) => {
    expect(list(rrule, lines).steps).toBeGreaterThan(100);
  });

  it("still reports ical.js's error for a long run of excluded occurrences", () => {
    const run = Array.from({ length: 501 }, (_, i) =>
      new Date(Date.UTC(2016, 0, 4 + i)).toISOString().slice(0, 10).replaceAll("-", ""),
    );
    expect(() => list("FREQ=DAILY", exdates(...run))).toThrow("max tries");
  });
});
