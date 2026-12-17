import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "../../ics/_tz-init.js";
import {
  addExdateToIcs,
  combineIcsComponents,
  createExceptionComponent,
  removeExceptionFromIcs,
  splitIcsByUid,
  splitRecurrenceIcs,
  truncateRecurrenceIcs,
} from "../../ics/components.js";
import { updateMasterEventIcs } from "../../ics/components.js";
import { IcsParseError } from "../../ics/errors.js";
import { generateEventIcs } from "../../ics/generate.js";
import { parseIcsEvents } from "../../ics/parse-events.js";

const masterIcs = generateEventIcs({
  title: "Weekly standup",
  start: "2026-05-04T13:00:00.000Z",
  end: "2026-05-04T13:30:00.000Z",
  uid: "components-test@pim-core",
  recurrenceRule: "FREQ=WEEKLY;BYDAY=MO",
  organizer: { email: "alice@example.com", name: "Alice Smith" },
  attendees: [{ email: "bob@example.com" }],
});

describe("createExceptionComponent", () => {
  it("creates a VEVENT block with RECURRENCE-ID and applies overrides", () => {
    const ex = createExceptionComponent(
      masterIcs,
      "vevent",
      "2026-05-11T13:00:00.000Z",
      {
        title: "Standup (moved)",
        start: "2026-05-11T15:00:00.000Z",
        end: "2026-05-11T15:30:00.000Z",
      },
      false,
    );
    expect(ex).toContain("BEGIN:VEVENT");
    expect(ex).toContain("END:VEVENT");
    expect(ex).toMatch(/RECURRENCE-ID/);
    expect(ex).toContain("Standup (moved)");
  });
});

describe("createExceptionComponent — categories and alarms", () => {
  const masterWithExtras = generateEventIcs({
    title: "Weekly standup",
    start: "2026-05-04T13:00:00.000Z",
    end: "2026-05-04T13:30:00.000Z",
    uid: "components-extras@pim-core",
    recurrenceRule: "FREQ=WEEKLY;BYDAY=MO",
    categories: ["Work", "Sync"],
    alarms: [{ type: "relative", trigger: -600 }],
  });
  const WEEK = { start: "2026-05-11T00:00:00.000Z", end: "2026-05-12T00:00:00.000Z" };

  it("inherits the master's VALARMs when no alarms override is given", () => {
    const ex = createExceptionComponent(
      masterWithExtras,
      "vevent",
      "2026-05-11T13:00:00.000Z",
      { title: "Moved" },
      false,
    );
    expect(ex).toContain("BEGIN:VALARM");
    expect(ex).toContain("TRIGGER:-PT10M");
    const occurrence = parseIcsEvents(combineIcsComponents(masterWithExtras, ex), WEEK)[0];
    expect(occurrence.title).toBe("Moved");
    expect(occurrence.alarms.map((a) => a.trigger)).toEqual([-600]);
  });

  it("replaces the alarms when an override is given", () => {
    const ex = createExceptionComponent(
      masterWithExtras,
      "vevent",
      "2026-05-11T13:00:00.000Z",
      { alarms: [{ type: "relative", trigger: -300 }] },
      false,
    );
    const occurrence = parseIcsEvents(combineIcsComponents(masterWithExtras, ex), WEEK)[0];
    expect(occurrence.alarms.map((a) => a.trigger)).toEqual([-300]);
  });

  it("clears the alarms when an empty override is given", () => {
    const ex = createExceptionComponent(
      masterWithExtras,
      "vevent",
      "2026-05-11T13:00:00.000Z",
      { alarms: [] },
      false,
    );
    expect(ex).not.toContain("BEGIN:VALARM");
  });

  it("writes categories as separate values on the override", () => {
    const inherited = createExceptionComponent(
      masterWithExtras,
      "vevent",
      "2026-05-11T13:00:00.000Z",
      {},
      false,
    );
    expect(inherited).toContain("CATEGORIES:Work,Sync");
    const replaced = createExceptionComponent(
      masterWithExtras,
      "vevent",
      "2026-05-11T13:00:00.000Z",
      { categories: ["Ops", "Standup"] },
      false,
    );
    const occurrence = parseIcsEvents(combineIcsComponents(masterWithExtras, replaced), WEEK)[0];
    expect(occurrence.categories).toEqual(["Ops", "Standup"]);
  });
});

describe("combineIcsComponents", () => {
  it("inserts the exception VEVENT into the master VCALENDAR", () => {
    const ex = createExceptionComponent(
      masterIcs,
      "vevent",
      "2026-05-11T13:00:00.000Z",
      { title: "Standup (moved)" },
      false,
    );
    const combined = combineIcsComponents(masterIcs, ex);
    expect(combined.match(/BEGIN:VEVENT/g)?.length).toBe(2);
    expect(combined).toContain("Standup (moved)");
  });

  it("replaces a prior exception with the same RECURRENCE-ID", () => {
    const ex1 = createExceptionComponent(
      masterIcs,
      "vevent",
      "2026-05-11T13:00:00.000Z",
      { title: "First override" },
      false,
    );
    const intermediate = combineIcsComponents(masterIcs, ex1);
    const ex2 = createExceptionComponent(
      masterIcs,
      "vevent",
      "2026-05-11T13:00:00.000Z",
      { title: "Second override" },
      false,
    );
    const combined = combineIcsComponents(intermediate, ex2);
    expect(combined.match(/BEGIN:VEVENT/g)?.length).toBe(2);
    expect(combined).not.toContain("First override");
    expect(combined).toContain("Second override");
  });
});

describe("addExdateToIcs", () => {
  it("appends an EXDATE for the given occurrence", () => {
    const updated = addExdateToIcs(masterIcs, "2026-05-11T13:00:00.000Z", false);
    expect(updated).toMatch(/EXDATE/);
  });
  it("is idempotent for the same date", () => {
    const once = addExdateToIcs(masterIcs, "2026-05-11T13:00:00.000Z", false);
    const twice = addExdateToIcs(once, "2026-05-11T13:00:00.000Z", false);
    expect((twice.match(/EXDATE/g) ?? []).length).toBe((once.match(/EXDATE/g) ?? []).length);
  });

  it("is idempotent for all-day EXDATE across DST boundaries (compare YYYY-MM-DD)", () => {
    // March 15, 2026 falls a week after US DST starts (Mar 8). A naive epoch-ms
    // comparison would interpret a date-only value differently when local tz
    // changes offset; the YMD-based check protects against that.
    const dailyMaster = generateEventIcs({
      title: "All-day daily",
      start: "2026-03-01T00:00:00.000Z",
      end: "2026-03-02T00:00:00.000Z",
      uid: "all-day-exdate@pim-core",
      allDay: true,
      recurrenceRule: "FREQ=DAILY;COUNT=30",
    });
    const once = addExdateToIcs(dailyMaster, "2026-03-15T00:00:00.000Z", true);
    const twice = addExdateToIcs(once, "2026-03-15T00:00:00.000Z", true);
    expect((twice.match(/EXDATE/g) ?? []).length).toBe((once.match(/EXDATE/g) ?? []).length);
  });
});

describe("combineIcsComponents — defensive guards", () => {
  it("rejects a full VCALENDAR-wrapped exception component", () => {
    const wrapped = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//x//EN\r\nBEGIN:VEVENT\r\nUID:x@pim-core\r\nDTSTAMP:20260101T000000Z\r\nRECURRENCE-ID:20260511T130000Z\r\nDTSTART:20260511T140000Z\r\nDTEND:20260511T143000Z\r\nSUMMARY:Bad shape\r\nEND:VEVENT\r\nEND:VCALENDAR`;
    expect(() => combineIcsComponents(masterIcs, wrapped)).toThrow(IcsParseError);
  });
});

const RECURRING_MASTER = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//test//EN",
  "BEGIN:VEVENT",
  "UID:weekly-1",
  "DTSTAMP:20260301T000000Z",
  "DTSTART:20260302T150000Z",
  "DTEND:20260302T153000Z",
  "SUMMARY:Weekly sync",
  "STATUS:TENTATIVE",
  "SEQUENCE:2",
  "RRULE:FREQ=WEEKLY;BYDAY=MO",
  "EXDATE:20260316T150000Z",
  "URL:https://example.com/meeting",
  "ORGANIZER;CN=alice:mailto:alice@example.com",
  "ATTENDEE;PARTSTAT=ACCEPTED;CN=Bob Jones:mailto:bob@example.com",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:weekly-1",
  "RECURRENCE-ID:20260309T150000Z",
  "DTSTAMP:20260301T000000Z",
  "DTSTART:20260309T160000Z",
  "DTEND:20260309T163000Z",
  "SUMMARY:Weekly sync (moved)",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

describe("updateMasterEventIcs", () => {
  it("changes only the requested field and preserves everything else", () => {
    const out = updateMasterEventIcs(RECURRING_MASTER, { title: "Weekly sync v2" });
    expect(out).toContain("SUMMARY:Weekly sync v2");
    expect(out).toContain("RRULE:FREQ=WEEKLY;BYDAY=MO");
    expect(out).toContain("EXDATE:20260316T150000Z");
    expect(out).toContain("RECURRENCE-ID:20260309T150000Z"); // exception override survives
    expect(out).toContain("PARTSTAT=ACCEPTED"); // attendee state survives
    expect(out).toContain("STATUS:TENTATIVE"); // status not rewritten
    expect(out).toContain("URL:https://example.com/meeting"); // unknown props survive
    expect(out).toContain("SEQUENCE:3"); // bumped from 2
  });

  it("writes categories as separate values, and an empty list removes them", () => {
    const tagged = updateMasterEventIcs(RECURRING_MASTER, { categories: ["Work", "Sync"] });
    expect(tagged).toContain("CATEGORIES:Work,Sync");
    expect(parseIcsEvents(tagged)[0].categories).toEqual(["Work", "Sync"]);
    const cleared = updateMasterEventIcs(tagged, { categories: [] });
    expect(cleared).not.toContain("CATEGORIES");
  });

  it("replaces the attendee list only when attendees are provided", () => {
    const out = updateMasterEventIcs(RECURRING_MASTER, {
      attendees: [{ email: "carol@example.com" }],
    });
    expect(out).toContain("mailto:carol@example.com");
    expect(out).not.toContain("mailto:bob@example.com");
  });

  it("rewrites DTSTART/DTEND when start/end provided, without touching RRULE", () => {
    const out = updateMasterEventIcs(RECURRING_MASTER, {
      start: "2026-03-02T16:00:00Z",
      end: "2026-03-02T16:30:00Z",
    });
    expect(out).toContain("DTSTART:20260302T160000Z");
    expect(out).toContain("RRULE:FREQ=WEEKLY;BYDAY=MO");
  });

  const ZONED_MASTER = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//test//EN",
    "BEGIN:VEVENT",
    "UID:weekly-tz-1",
    "DTSTAMP:20260301T000000Z",
    "DTSTART;TZID=America/New_York:20260302T100000",
    "DTEND;TZID=America/New_York:20260302T103000",
    "SUMMARY:Weekly sync NY",
    "SEQUENCE:0",
    "RRULE:FREQ=WEEKLY;BYDAY=MO",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  it("preserves the existing TZID when start is updated without a timezone override", () => {
    const out = updateMasterEventIcs(ZONED_MASTER, { start: "2026-03-02T11:00:00-05:00" });
    // Updated DTSTART keeps its zone (not flattened to a UTC Z instant) so the
    // RRULE keeps resolving 11:00 local across DST rather than drifting.
    expect(out).toContain("DTSTART;TZID=America/New_York:20260302T110000");
    expect(out).not.toMatch(/DTSTART[^\n]*:\d{8}T\d{6}Z/);
    // DTEND moves with it, keeping the 30-minute length, and stays zoned:
    // no mismatched pair. (It used to stay at 10:30, before the new start.)
    expect(out).toContain("DTEND;TZID=America/New_York:20260302T113000");
    expect(out).toContain("RRULE:FREQ=WEEKLY;BYDAY=MO");
  });

  it("lets updates.timezone override the existing TZID", () => {
    const out = updateMasterEventIcs(ZONED_MASTER, {
      start: "2026-03-02T09:00:00-08:00",
      timezone: "America/Los_Angeles",
    });
    expect(out).toContain("DTSTART;TZID=America/Los_Angeles:20260302T090000");
    expect(out).not.toContain("DTSTART;TZID=America/New_York");
  });
});

describe("splitIcsByUid", () => {
  const MULTI = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//test//EN",
    "BEGIN:VTIMEZONE",
    "TZID:America/Chicago",
    "BEGIN:STANDARD",
    "DTSTART:20261101T020000",
    "TZOFFSETFROM:-0500",
    "TZOFFSETTO:-0600",
    "END:STANDARD",
    "END:VTIMEZONE",
    "BEGIN:VEVENT",
    "UID:a-1",
    "DTSTAMP:20260301T000000Z",
    "DTSTART:20260302T150000Z",
    "DTEND:20260302T153000Z",
    "SUMMARY:Event A",
    "RRULE:FREQ=WEEKLY",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:a-1",
    "RECURRENCE-ID:20260309T150000Z",
    "DTSTAMP:20260301T000000Z",
    "DTSTART:20260309T160000Z",
    "DTEND:20260309T163000Z",
    "SUMMARY:Event A moved",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:b-2",
    "DTSTAMP:20260301T000000Z",
    "DTSTART:20260401T150000Z",
    "DTEND:20260401T153000Z",
    "SUMMARY:Event B",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  it("groups master + overrides per UID and copies VTIMEZONE into each", () => {
    const groups = splitIcsByUid(MULTI);
    expect(groups.map((g) => g.uid).sort()).toEqual(["a-1", "b-2"]);
    const a = groups.find((g) => g.uid === "a-1")!.ics;
    expect(a.match(/BEGIN:VEVENT/g)).toHaveLength(2); // master + override
    expect(a).toContain("TZID:America/Chicago");
    const b = groups.find((g) => g.uid === "b-2")!.ics;
    expect(b.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(b).not.toContain("Event A");
  });
});

describe("removeExceptionFromIcs", () => {
  it("removes a TZID-form override that the old regex missed", () => {
    const ICS = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//test//EN",
      "BEGIN:VTIMEZONE",
      "TZID:America/Chicago",
      "BEGIN:DAYLIGHT",
      "DTSTART:20260308T030000",
      "TZOFFSETFROM:-0600",
      "TZOFFSETTO:-0500",
      "END:DAYLIGHT",
      "END:VTIMEZONE",
      "BEGIN:VEVENT",
      "UID:tz-1",
      "DTSTAMP:20260301T000000Z",
      "DTSTART;TZID=America/Chicago:20260302T100000",
      "DTEND;TZID=America/Chicago:20260302T103000",
      "SUMMARY:Standup",
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:tz-1",
      "RECURRENCE-ID;TZID=America/Chicago:20260309T100000",
      "DTSTAMP:20260301T000000Z",
      "DTSTART;TZID=America/Chicago:20260309T110000",
      "DTEND;TZID=America/Chicago:20260309T113000",
      "SUMMARY:Standup (moved)",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    // 2026-03-09 10:00 Chicago (CDT, UTC-5) = 15:00Z
    const out = removeExceptionFromIcs(ICS, "2026-03-09T15:00:00.000Z", false);
    expect(out).not.toContain("Standup (moved)");
    expect(out).toContain("RRULE:FREQ=WEEKLY;BYDAY=MO"); // master untouched
  });
});

describe("truncateRecurrenceIcs", () => {
  const SERIES = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//test//EN",
    "BEGIN:VEVENT",
    "UID:trunc-1",
    "DTSTAMP:20260301T000000Z",
    "DTSTART:20260302T150000Z",
    "DTEND:20260302T153000Z",
    "SUMMARY:Weekly sync",
    "SEQUENCE:3",
    "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=20",
    "RDATE:20260305T150000Z,20260402T150000Z",
    "EXDATE:20260309T150000Z",
    "EXDATE:20260406T150000Z",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:trunc-1",
    "RECURRENCE-ID:20260316T150000Z",
    "DTSTAMP:20260301T000000Z",
    "DTSTART:20260316T160000Z",
    "DTEND:20260316T163000Z",
    "SUMMARY:Weekly sync moved and kept",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:trunc-1",
    "RECURRENCE-ID:20260413T150000Z",
    "DTSTAMP:20260301T000000Z",
    "DTSTART:20260413T160000Z",
    "DTEND:20260413T163000Z",
    "SUMMARY:Weekly sync moved and dropped",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  it("ends the rule one second before the cut and drops COUNT", () => {
    const out = truncateRecurrenceIcs(SERIES, "2026-03-30T15:00:00.000Z", false)!;
    expect(out).toContain("RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20260330T145959Z");
    expect(out).not.toContain("COUNT");
    expect(out).toContain("SEQUENCE:4");
    const occurrences = parseIcsEvents(out, {
      start: "2026-03-01T00:00:00Z",
      end: "2026-06-01T00:00:00Z",
    });
    const starts = occurrences.map((e) => e.occurrenceDate);
    expect(starts).toContain("2026-03-23T15:00:00.000Z");
    expect(starts).not.toContain("2026-03-30T15:00:00.000Z");
    expect(starts.every((d) => d! < "2026-03-30")).toBe(true);
  });

  it("keeps overrides, RDATEs and EXDATEs before the cut and removes those after", () => {
    const out = truncateRecurrenceIcs(SERIES, "2026-03-30T15:00:00.000Z", false)!;
    expect(out).toContain("SUMMARY:Weekly sync moved and kept");
    expect(out).not.toContain("SUMMARY:Weekly sync moved and dropped");
    expect(out).toContain("RDATE:20260305T150000Z");
    expect(out).not.toContain("20260402T150000Z");
    expect(out).toContain("EXDATE:20260309T150000Z");
    expect(out).not.toContain("EXDATE:20260406T150000Z");
  });

  it("returns null when the cut is at or before the first occurrence", () => {
    expect(truncateRecurrenceIcs(SERIES, "2026-03-02T15:00:00.000Z", false)).toBeNull();
    expect(truncateRecurrenceIcs(SERIES, "2026-01-01T00:00:00.000Z", false)).toBeNull();
  });

  it("writes a DATE-valued UNTIL on the previous day for an all-day series", () => {
    const allDay = generateEventIcs({
      title: "Daily",
      start: "2026-03-01T00:00:00.000Z",
      end: "2026-03-02T00:00:00.000Z",
      uid: "trunc-all-day@pim-core",
      allDay: true,
      recurrenceRule: "FREQ=DAILY;COUNT=30",
    });
    const out = truncateRecurrenceIcs(allDay, "2026-03-10T00:00:00.000Z", true)!;
    expect(out).toContain("UNTIL=20260309");
    expect(out).not.toMatch(/UNTIL=20260309T/);
    const occurrences = parseIcsEvents(out, {
      start: "2026-03-01T00:00:00Z",
      end: "2026-04-01T00:00:00Z",
    });
    expect(occurrences).toHaveLength(9);
  });

  it("throws when the master has no RRULE", () => {
    expect(() =>
      truncateRecurrenceIcs(
        SERIES.replace("RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=20\r\n", ""),
        "2026-03-30T15:00:00.000Z",
        false,
      ),
    ).toThrow(IcsParseError);
  });
});

describe("splitRecurrenceIcs", () => {
  const SERIES = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//test//EN",
    "BEGIN:VEVENT",
    "UID:split-1",
    "DTSTAMP:20260301T000000Z",
    "DTSTART:20260302T150000Z",
    "DTEND:20260302T153000Z",
    "SUMMARY:Weekly sync",
    "LOCATION:Room A",
    "SEQUENCE:3",
    "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10",
    "EXDATE:20260309T150000Z",
    "EXDATE:20260413T150000Z",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:split-1",
    "RECURRENCE-ID:20260316T150000Z",
    "DTSTAMP:20260301T000000Z",
    "DTSTART:20260316T160000Z",
    "DTEND:20260316T163000Z",
    "SUMMARY:Weekly sync moved",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const RANGE = { start: "2026-03-01T00:00:00Z", end: "2026-07-01T00:00:00Z" };
  const CUT = "2026-03-30T15:00:00.000Z";

  it("ends the old series before the cut and starts the new one at it", () => {
    const { before, after } = splitRecurrenceIcs(SERIES, CUT, false, "split-1-tail")!;
    expect(before).toContain("UID:split-1\r\n");
    expect(before).toContain("UNTIL=20260330T145959Z");
    expect(after).toContain("UID:split-1-tail");
    expect(after).toContain("DTSTART:20260330T150000Z");
    expect(after).toContain("DTEND:20260330T153000Z");
    expect(after).toContain("SUMMARY:Weekly sync");
    expect(after).toContain("LOCATION:Room A");
  });

  it("together the two series cover exactly the original occurrences", () => {
    const { before, after } = splitRecurrenceIcs(SERIES, CUT, false, "split-1-tail")!;
    const original = parseIcsEvents(SERIES, RANGE).map((e) => e.occurrenceDate);
    const combined = [
      ...parseIcsEvents(before, RANGE).map((e) => e.occurrenceDate),
      ...parseIcsEvents(after, RANGE).map((e) => e.occurrenceDate),
    ];
    expect(combined).toEqual(original);
    // COUNT=10 minus the four rule instances before 30 Mar (2, 9, 16, 23).
    expect(after).toContain("COUNT=6");
  });

  it("splits EXDATEs between the halves and drops overrides from the tail", () => {
    const { before, after } = splitRecurrenceIcs(SERIES, CUT, false, "split-1-tail")!;
    expect(before).toContain("EXDATE:20260309T150000Z");
    expect(before).not.toContain("EXDATE:20260413T150000Z");
    expect(after).not.toContain("EXDATE:20260309T150000Z");
    expect(after).toContain("EXDATE:20260413T150000Z");
    expect(before).toContain("Weekly sync moved");
    expect(after).not.toContain("RECURRENCE-ID");
  });

  it("starts the tail at SEQUENCE 0 with a fresh DTSTAMP", () => {
    const { after } = splitRecurrenceIcs(SERIES, CUT, false, "split-1-tail")!;
    expect(after).toContain("SEQUENCE:0");
    expect(after).not.toContain("DTSTAMP:20260301T000000Z");
  });

  it("keeps an UNTIL rule and the master's TZID on the tail", () => {
    const zoned = generateEventIcs({
      title: "Zoned",
      start: "2026-03-02T15:00:00.000Z",
      end: "2026-03-02T15:30:00.000Z",
      uid: "split-zoned@pim-core",
      recurrenceRule: "FREQ=WEEKLY;UNTIL=20260601T000000Z",
      timezone: "America/Chicago",
    });
    // 09:00 Chicago is 15:00Z in March before DST and 14:00Z after; the
    // 30 March occurrence is the latter, and the split insists on the real one.
    const { after } = splitRecurrenceIcs(
      zoned,
      "2026-03-30T14:00:00.000Z",
      false,
      "split-zoned-tail",
    )!;
    expect(after).toContain("UNTIL=20260601T000000Z");
    expect(after).toContain("DTSTART;TZID=America/Chicago:20260330T090000");
    expect(after).toContain("DTEND;TZID=America/Chicago:20260330T093000");
  });

  it("returns null when the cut is at the first occurrence", () => {
    expect(splitRecurrenceIcs(SERIES, "2026-03-02T15:00:00.000Z", false, "x")).toBeNull();
  });

  it("throws when nothing remains at or after the cut", () => {
    expect(() => splitRecurrenceIcs(SERIES, "2027-01-01T00:00:00.000Z", false, "x")).toThrow(
      IcsParseError,
    );
  });

  it("refuses a cut that is not an occurrence of the series", () => {
    // A Tuesday, and a Monday at the wrong time: neither is generated by the rule.
    expect(() => splitRecurrenceIcs(SERIES, "2026-03-31T15:00:00.000Z", false, "x")).toThrow(
      /No occurrence at 2026-03-31T15:00:00.000Z/,
    );
    expect(() => splitRecurrenceIcs(SERIES, "2026-03-30T15:30:00.000Z", false, "x")).toThrow(
      IcsParseError,
    );
  });

  it("accepts a cut at an RDATE-added occurrence", () => {
    const withRdate = SERIES.replace(
      "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10",
      "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10\r\nRDATE:20260401T150000Z",
    );
    const { after } = splitRecurrenceIcs(withRdate, "2026-04-01T15:00:00.000Z", false, "t")!;
    expect(after).toContain("DTSTART:20260401T150000Z");
  });

  it("counts the overrides at or after the cut that the split discards", () => {
    const { droppedOverrides: none } = splitRecurrenceIcs(SERIES, CUT, false, "x")!;
    expect(none).toBe(0);
    const { droppedOverrides } = splitRecurrenceIcs(
      SERIES,
      "2026-03-09T15:00:00.000Z",
      false,
      "x",
    )!;
    expect(droppedOverrides).toBe(1);
  });
});

describe("EXDATE handling (#40)", () => {
  const RANGE = { start: "2026-03-01T00:00:00Z", end: "2026-03-20T00:00:00Z" };
  const starts = (ics: string) =>
    parseIcsEvents(ics, RANGE).map((e) => `${e.title}@${e.start.slice(5, 16)}`);

  /** A zoned daily series with one TZID-form and one UTC-form exclusion, plus an override. */
  function zonedSeries(): string {
    const base = generateEventIcs({
      title: "Std",
      start: "2026-03-02T16:00:00.000Z",
      end: "2026-03-02T16:30:00.000Z",
      uid: "exdate@pim-core",
      recurrenceRule: "FREQ=DAILY;COUNT=6",
      timezone: "America/Chicago",
    }).replace(
      "RRULE:FREQ=DAILY;COUNT=6",
      "RRULE:FREQ=DAILY;COUNT=6\r\nEXDATE;TZID=America/Chicago:20260303T100000\r\nEXDATE:20260304T160000Z",
    );
    return combineIcsComponents(
      base,
      createExceptionComponent(
        base,
        "vevent",
        "2026-03-06T16:00:00.000Z",
        { title: "moved6" },
        false,
      ),
    );
  }

  it("expands with TZID-form, UTC-form and multi-value EXDATEs all honoured", () => {
    const multi = zonedSeries().replace(
      "EXDATE;TZID=America/Chicago:20260303T100000\r\nEXDATE:20260304T160000Z",
      "EXDATE;TZID=America/Chicago:20260303T100000,20260304T100000",
    );
    expect(starts(zonedSeries())).toEqual([
      "Std@03-02T16:00",
      "Std@03-05T16:00",
      "moved6@03-06T16:00",
      "Std@03-07T16:00",
    ]);
    expect(starts(multi)).toEqual(starts(zonedSeries()));
  });

  it("addExdateToIcs is idempotent against TZID-form and multi-value exclusions", () => {
    const ics = zonedSeries();
    expect(addExdateToIcs(ics, "2026-03-03T16:00:00.000Z", false)).toBe(ics);
    expect(addExdateToIcs(ics, "2026-03-04T16:00:00.000Z", false)).toBe(ics);
    const multi = ics.replace(
      "EXDATE;TZID=America/Chicago:20260303T100000\r\nEXDATE:20260304T160000Z",
      "EXDATE;TZID=America/Chicago:20260303T100000,20260304T100000",
    );
    expect(addExdateToIcs(multi, "2026-03-04T16:00:00.000Z", false)).toBe(multi);
  });

  it("a plain field edit on the master leaves every exclusion in place", () => {
    const edited = updateMasterEventIcs(zonedSeries(), { title: "Renamed" });
    expect(edited).toContain("EXDATE;TZID=America/Chicago:20260303T100000");
    expect(edited).toContain("EXDATE:20260304T160000Z");
    expect(starts(edited)).toEqual([
      "Renamed@03-02T16:00",
      "Renamed@03-05T16:00",
      "moved6@03-06T16:00",
      "Renamed@03-07T16:00",
    ]);
  });

  it("moving the series moves its exclusions and overrides with it", () => {
    const moved = updateMasterEventIcs(zonedSeries(), {
      start: "2026-03-02T17:00:00.000Z",
      end: "2026-03-02T17:30:00.000Z",
      timezone: "America/Chicago",
    });
    expect(moved).toContain("EXDATE;TZID=America/Chicago:20260303T110000");
    expect(moved).toContain("EXDATE:20260304T170000Z");
    expect(moved).toContain("RECURRENCE-ID:20260306T170000Z");
    // Cancelled occurrences stay cancelled; the override still applies and
    // keeps the time it was explicitly given.
    expect(starts(moved)).toEqual([
      "Std@03-02T17:00",
      "Std@03-05T17:00",
      "moved6@03-06T16:00",
      "Std@03-07T17:00",
    ]);
  });

  it("moving a zoned series keeps exclusions at the same local hour across a DST change", () => {
    // Daily 09:00 Chicago from 2 March; the US spring-forward is 8 March 2026.
    // One exclusion before it (09:00 CST = 15:00Z, in TZID form) and one
    // after (09:00 CDT = 14:00Z, in UTC form).
    const series = generateEventIcs({
      title: "Std",
      start: "2026-03-02T15:00:00.000Z",
      end: "2026-03-02T15:30:00.000Z",
      uid: "exdate-dst@pim-core",
      recurrenceRule: "FREQ=DAILY;COUNT=12",
      timezone: "America/Chicago",
    }).replace(
      "RRULE:FREQ=DAILY;COUNT=12",
      "RRULE:FREQ=DAILY;COUNT=12\r\nEXDATE;TZID=America/Chicago:20260304T090000\r\nEXDATE:20260310T140000Z",
    );
    const moved = updateMasterEventIcs(series, {
      start: "2026-03-02T16:00:00.000Z",
      end: "2026-03-02T16:30:00.000Z",
      timezone: "America/Chicago",
    });
    expect(moved).toContain("EXDATE;TZID=America/Chicago:20260304T100000");
    expect(moved).toContain("EXDATE:20260310T150000Z");
    const days = parseIcsEvents(moved, RANGE).map((e) => e.start);
    expect(days).toContain("2026-03-03T16:00:00.000Z"); // 10:00 CST
    expect(days).not.toContain("2026-03-04T16:00:00.000Z"); // excluded, 10:00 CST
    expect(days).not.toContain("2026-03-10T15:00:00.000Z"); // excluded, 10:00 CDT
    expect(days).toContain("2026-03-11T15:00:00.000Z"); // 10:00 CDT
  });

  it("moving the series moves an RDATE-added occurrence with it", () => {
    // An extra 14:00 CST occurrence, a time the daily 10:00 rule never
    // generates, so the expansion checks below can only be satisfied by RDATE.
    const series = zonedSeries().replace(
      "EXDATE:20260304T160000Z",
      "EXDATE:20260304T160000Z\r\nRDATE:20260307T200000Z",
    );
    expect(starts(series)).toContain("Std@03-07T20:00");
    const moved = updateMasterEventIcs(series, {
      start: "2026-03-02T17:00:00.000Z",
      end: "2026-03-02T17:30:00.000Z",
      timezone: "America/Chicago",
    });
    expect(moved).toContain("RDATE:20260307T210000Z");
    expect(starts(moved)).toContain("Std@03-07T21:00");
    expect(starts(moved)).not.toContain("Std@03-07T20:00");
  });

  it("moving an all-day series shifts DATE-valued exclusions by whole days", () => {
    const allDay = generateEventIcs({
      title: "Day",
      start: "2026-03-02T00:00:00.000Z",
      end: "2026-03-03T00:00:00.000Z",
      uid: "exdate-all-day@pim-core",
      allDay: true,
      recurrenceRule: "FREQ=DAILY;COUNT=5",
    });
    const excluded = addExdateToIcs(allDay, "2026-03-04T00:00:00.000Z", true);
    const moved = updateMasterEventIcs(excluded, {
      start: "2026-03-09T00:00:00.000Z",
      end: "2026-03-10T00:00:00.000Z",
    });
    expect(moved).toContain("EXDATE;VALUE=DATE:20260311");
    expect(parseIcsEvents(moved, RANGE).map((e) => e.start.slice(5, 10))).toEqual([
      "03-09",
      "03-10",
      "03-12",
      "03-13",
    ]);
  });

  it("editing a cancelled occurrence brings it back as the override", () => {
    const ics = zonedSeries();
    const back = combineIcsComponents(
      ics,
      createExceptionComponent(
        ics,
        "vevent",
        "2026-03-04T16:00:00.000Z",
        { title: "back4" },
        false,
      ),
    );
    expect(back).not.toContain("EXDATE:20260304T160000Z");
    expect(back).toContain("EXDATE;TZID=America/Chicago:20260303T100000");
    expect(starts(back)).toEqual([
      "Std@03-02T16:00",
      "back4@03-04T16:00",
      "Std@03-05T16:00",
      "moved6@03-06T16:00",
      "Std@03-07T16:00",
    ]);
  });

  it("drops only the matching value from a multi-value EXDATE", () => {
    const multi = zonedSeries().replace(
      "EXDATE;TZID=America/Chicago:20260303T100000\r\nEXDATE:20260304T160000Z",
      "EXDATE;TZID=America/Chicago:20260303T100000,20260304T100000",
    );
    const back = combineIcsComponents(
      multi,
      createExceptionComponent(
        multi,
        "vevent",
        "2026-03-04T16:00:00.000Z",
        { title: "back4" },
        false,
      ),
    );
    expect(back).toContain("EXDATE;TZID=America/Chicago:20260303T100000\r\n");
    expect(back).not.toContain("20260304T100000");
    expect(starts(back)).toContain("back4@03-04T16:00");
  });
});

describe("all-day values carry VALUE=DATE once", () => {
  const SERIES = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:e1",
    "DTSTAMP:20260101T000000Z",
    "DTSTART;VALUE=DATE:20261116",
    "DTEND;VALUE=DATE:20261117",
    "RRULE:FREQ=WEEKLY;COUNT=5",
    "SUMMARY:x",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  /** Every DTSTART/DTEND/EXDATE/RECURRENCE-ID line in `ics`. */
  const timeLines = (ics: string) =>
    ics.split(/\r?\n/).filter((l) => /^(DTSTART|DTEND|EXDATE|RECURRENCE-ID)[;:]/.test(l));
  const once = (ics: string | null) => {
    expect(ics).not.toBeNull();
    const lines = timeLines(ics as string);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines)
      expect(line.match(/VALUE=DATE/gi)?.length ?? 0, line).toBeLessThanOrEqual(1);
    return lines;
  };

  it("updateMasterEventIcs", () => {
    expect(once(updateMasterEventIcs(SERIES, { start: "2026-11-18", end: "2026-11-19" }))).toEqual(
      expect.arrayContaining(["DTSTART;VALUE=DATE:20261118", "DTEND;VALUE=DATE:20261119"]),
    );
  });

  it("addExdateToIcs", () => {
    expect(once(addExdateToIcs(SERIES, "2026-11-23", true))).toContain(
      "EXDATE;VALUE=DATE:20261123",
    );
  });

  it("createExceptionComponent", () => {
    expect(
      once(createExceptionComponent(SERIES, "vevent", "2026-11-23", { title: "y" }, true)),
    ).toEqual([
      "RECURRENCE-ID;VALUE=DATE:20261123",
      "DTSTART;VALUE=DATE:20261123",
      "DTEND;VALUE=DATE:20261124",
    ]);
  });

  it("splitRecurrenceIcs and truncateRecurrenceIcs", () => {
    const split = splitRecurrenceIcs(SERIES, "2026-11-30", true, "tail");
    if (!split) throw new Error("expected a split");
    once(split.before);
    expect(once(split.after)).toContain("DTSTART;VALUE=DATE:20261130");
    once(truncateRecurrenceIcs(SERIES, "2026-11-30", true));
  });

  it("switches a property between date and date-time cleanly", () => {
    const timed = updateMasterEventIcs(SERIES, {
      allDay: false,
      start: "2026-11-16T14:00:00.000Z",
      end: "2026-11-16T15:00:00.000Z",
    });
    expect(timeLines(timed)).toEqual(["DTSTART:20261116T140000Z", "DTEND:20261116T150000Z"]);
    const back = updateMasterEventIcs(timed, {
      allDay: true,
      start: "2026-11-16",
      end: "2026-11-17",
    });
    expect(timeLines(back)).toEqual(["DTSTART;VALUE=DATE:20261116", "DTEND;VALUE=DATE:20261117"]);
    // ...and parses back to what was written.
    expect(parseIcsEvents(back)[0]).toMatchObject({
      allDay: true,
      start: "2026-11-16T00:00:00.000Z",
    });
  });
});

describe("updateMasterEventIcs keeps the length when only start moves", () => {
  const event = (start: string, end: string) =>
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:e1",
      "DTSTAMP:20260101T000000Z",
      start,
      end,
      "SUMMARY:x",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
  const times = (ics: string) => ics.split(/\r?\n/).filter((l) => /^DT(START|END)[;:]/.test(l));

  it("for a timed event", () => {
    const ics = event("DTSTART:20261116T140000Z", "DTEND:20261116T150000Z");
    expect(times(updateMasterEventIcs(ics, { start: "2026-11-18T14:00:00.000Z" }))).toEqual([
      "DTSTART:20261118T140000Z",
      "DTEND:20261118T150000Z",
    ]);
  });

  it("for an all-day event spanning days", () => {
    const ics = event("DTSTART;VALUE=DATE:20261116", "DTEND;VALUE=DATE:20261118");
    expect(times(updateMasterEventIcs(ics, { start: "2026-11-20" }))).toEqual([
      "DTSTART;VALUE=DATE:20261120",
      "DTEND;VALUE=DATE:20261122",
    ]);
  });

  it("in its own zone", () => {
    const ics = event(
      "DTSTART;TZID=America/Chicago:20261116T083000",
      "DTEND;TZID=America/Chicago:20261116T093000",
    );
    expect(times(updateMasterEventIcs(ics, { start: "2026-11-18T16:00:00.000Z" }))).toEqual([
      "DTSTART;TZID=America/Chicago:20261118T100000",
      "DTEND;TZID=America/Chicago:20261118T110000",
    ]);
  });

  it("gives at least a day when a timed event turns all-day with only a start", () => {
    const ics = event("DTSTART:20261116T140000Z", "DTEND:20261116T150000Z");
    expect(times(updateMasterEventIcs(ics, { allDay: true, start: "2026-11-18" }))).toEqual([
      "DTSTART;VALUE=DATE:20261118",
      "DTEND;VALUE=DATE:20261119",
    ]);
  });

  it("leaves an explicit end alone, and an end-only update moves only the end", () => {
    const ics = event("DTSTART:20261116T140000Z", "DTEND:20261116T150000Z");
    expect(
      times(
        updateMasterEventIcs(ics, {
          start: "2026-11-18T14:00:00.000Z",
          end: "2026-11-18T18:00:00.000Z",
        }),
      ),
    ).toEqual(["DTSTART:20261118T140000Z", "DTEND:20261118T180000Z"]);
    expect(times(updateMasterEventIcs(ics, { end: "2026-11-16T16:00:00.000Z" }))).toEqual([
      "DTSTART:20261116T140000Z",
      "DTEND:20261116T160000Z",
    ]);
  });
});

describe("updateMasterEventIcs keeps the length in wall-clock time (#167 review)", () => {
  // Node honours a runtime TZ change: replay on a host that has DST.
  beforeAll(() => vi.stubEnv("TZ", "America/New_York"));
  afterAll(() => vi.unstubAllEnvs());

  const event = (start: string, end: string) =>
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:e1",
      "DTSTAMP:20260101T000000Z",
      start,
      end,
      "SUMMARY:x",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
  const times = (ics: string) => ics.split(/\r?\n/).filter((l) => /^DT(START|END)[;:]/.test(l));

  it("really runs on a host with DST", () => {
    expect(new Date("2026-03-07T12:00:00Z").getTimezoneOffset()).not.toBe(
      new Date("2026-03-10T12:00:00Z").getTimezoneOffset(),
    );
  });

  it("keeps a three-day all-day event three days across the host's spring-forward", () => {
    const ics = event("DTSTART;VALUE=DATE:20260307", "DTEND;VALUE=DATE:20260310");
    expect(times(updateMasterEventIcs(ics, { start: "2026-04-01" }))).toEqual([
      "DTSTART;VALUE=DATE:20260401",
      "DTEND;VALUE=DATE:20260404",
    ]);
  });

  it("keeps a floating event's wall-clock length", () => {
    const ics = event("DTSTART:20260307T090000", "DTEND:20260309T090000");
    expect(times(updateMasterEventIcs(ics, { start: "2026-04-01T09:00:00Z" }))).toEqual([
      "DTSTART:20260401T090000Z",
      "DTEND:20260403T090000Z",
    ]);
  });

  it("keeps a zoned event's wall-clock length across that zone's DST change", () => {
    // 18:00 to 18:00 over Mar 8 is 47 hours absolute, two days on the wall.
    const ics = event(
      "DTSTART;TZID=America/New_York:20260306T180000",
      "DTEND;TZID=America/New_York:20260308T180000",
    );
    expect(times(updateMasterEventIcs(ics, { start: "2026-02-27T23:00:00.000Z" }))).toEqual([
      "DTSTART;TZID=America/New_York:20260227T180000",
      "DTEND;TZID=America/New_York:20260301T180000",
    ]);
  });
});

describe("updateMasterEventIcs converts a series between all-day and timed", () => {
  // Weekly from Mon Nov 16, last on Dec 14; Nov 30 cancelled, an extra day on
  // Thu Dec 3, and the Nov 23 occurrence renamed.
  const ALLDAY_SERIES = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:s1",
    "DTSTAMP:20260101T000000Z",
    "DTSTART;VALUE=DATE:20261116",
    "DTEND;VALUE=DATE:20261117",
    "RRULE:FREQ=WEEKLY;UNTIL=20261214",
    "EXDATE;VALUE=DATE:20261130",
    "RDATE;VALUE=DATE:20261203",
    "SUMMARY:Gym",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:s1",
    "DTSTAMP:20260101T000000Z",
    "RECURRENCE-ID;VALUE=DATE:20261123",
    "DTSTART;VALUE=DATE:20261123",
    "DTEND;VALUE=DATE:20261124",
    "SUMMARY:Gym (moved)",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const RANGE = { start: "2026-11-01T00:00:00Z", end: "2027-01-01T00:00:00Z" };
  const lines = (ics: string, re: RegExp) => ics.split(/\r?\n/).filter((l) => re.test(l));

  it("all-day → timed keeps every occurrence, exclusion, addition and override", () => {
    const out = updateMasterEventIcs(ALLDAY_SERIES, {
      allDay: false,
      start: "2026-11-16T20:00:00.000Z", // 14:00 Chicago
      end: "2026-11-16T21:00:00.000Z",
      timezone: "America/Chicago",
    });
    expect(lines(out, /^(DTSTART|DTEND|RRULE|EXDATE|RDATE|RECURRENCE-ID)[;:]/)).toEqual([
      "DTSTART;TZID=America/Chicago:20261116T140000",
      "DTEND;TZID=America/Chicago:20261116T150000",
      // UNTIL is UTC with a zoned DTSTART (RFC 5545 §3.3.10), at the last day's start.
      "RRULE:FREQ=WEEKLY;UNTIL=20261214T200000Z",
      "EXDATE;TZID=America/Chicago:20261130T140000",
      "RDATE;TZID=America/Chicago:20261203T140000",
      "RECURRENCE-ID;TZID=America/Chicago:20261123T140000",
      "DTSTART;VALUE=DATE:20261123",
      "DTEND;VALUE=DATE:20261124",
    ]);
    const occ = parseIcsEvents(out, RANGE).map((e) => [e.start, e.title]);
    expect(occ).toEqual([
      ["2026-11-16T20:00:00.000Z", "Gym"],
      ["2026-11-23T00:00:00.000Z", "Gym (moved)"], // the override keeps its own times
      ["2026-12-03T20:00:00.000Z", "Gym"],
      ["2026-12-07T20:00:00.000Z", "Gym"],
      ["2026-12-14T20:00:00.000Z", "Gym"],
    ]);
  });

  it("all-day → timed moved to another day shifts the slots by whole days", () => {
    const out = updateMasterEventIcs(ALLDAY_SERIES, {
      allDay: false,
      start: "2026-11-17T20:00:00.000Z", // Tue 14:00 Chicago
      end: "2026-11-17T21:00:00.000Z",
      timezone: "America/Chicago",
    });
    expect(lines(out, /^(EXDATE|RDATE|RECURRENCE-ID)[;:]/)).toEqual([
      "EXDATE;TZID=America/Chicago:20261201T140000",
      "RDATE;TZID=America/Chicago:20261204T140000",
      "RECURRENCE-ID;TZID=America/Chicago:20261124T140000",
    ]);
  });

  it("all-day → timed in UTC writes Z values", () => {
    const out = updateMasterEventIcs(ALLDAY_SERIES, {
      allDay: false,
      start: "2026-11-16T09:00:00.000Z",
      end: "2026-11-16T10:00:00.000Z",
    });
    expect(lines(out, /^(DTSTART|RRULE|EXDATE)[;:]/).slice(0, 3)).toEqual([
      "DTSTART:20261116T090000Z",
      "RRULE:FREQ=WEEKLY;UNTIL=20261214T090000Z",
      "EXDATE:20261130T090000Z",
    ]);
  });

  it("timed → all-day converts back to the local dates", () => {
    const timed = updateMasterEventIcs(ALLDAY_SERIES, {
      allDay: false,
      start: "2026-11-17T04:00:00.000Z", // 22:00 Chicago on Mon Nov 16: UTC is already Tuesday
      end: "2026-11-17T05:00:00.000Z",
      timezone: "America/Chicago",
    });
    const back = updateMasterEventIcs(timed, {
      allDay: true,
      start: "2026-11-16",
      end: "2026-11-17",
    });
    expect(
      lines(back, /^(DTSTART|DTEND|RRULE|EXDATE|RDATE|RECURRENCE-ID)[;:]/).slice(0, 6),
    ).toEqual([
      "DTSTART;VALUE=DATE:20261116",
      "DTEND;VALUE=DATE:20261117",
      "RRULE:FREQ=WEEKLY;UNTIL=20261214",
      "EXDATE;VALUE=DATE:20261130",
      "RDATE;VALUE=DATE:20261203",
      "RECURRENCE-ID;VALUE=DATE:20261123",
    ]);
    expect(parseIcsEvents(back, RANGE).map((e) => e.start.slice(0, 10))).toEqual([
      "2026-11-16",
      "2026-11-23",
      "2026-12-03",
      "2026-12-07",
      "2026-12-14",
    ]);
  });

  it("an all-day series moved by date keeps its exclusions on whole days", () => {
    const out = updateMasterEventIcs(ALLDAY_SERIES, { start: "2026-11-17", end: "2026-11-18" });
    expect(lines(out, /^(EXDATE|RECURRENCE-ID)[;:]/)).toEqual([
      "EXDATE;VALUE=DATE:20261201",
      "RECURRENCE-ID;VALUE=DATE:20261124",
    ]);
  });
});

describe("timed → all-day keeps the series' real last day (#173 review)", () => {
  const daily = (start: string, rrule: string) =>
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:d1",
      "DTSTAMP:20260101T000000Z",
      start,
      start.replace("DTSTART", "DTEND").replace("T100000", "T110000"),
      rrule,
      "SUMMARY:x",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
  const RANGE = { start: "2026-11-01T00:00:00Z", end: "2026-12-31T00:00:00Z" };
  const days = (ics: string) => parseIcsEvents(ics, RANGE).map((e) => e.start.slice(0, 10));
  const toAllDay = (ics: string) =>
    updateMasterEventIcs(ics, { allDay: true, start: "2026-11-16", end: "2026-11-17" });

  it("after a span=future cut, does not bring the cut day back", () => {
    const series = daily("DTSTART;TZID=America/Los_Angeles:20261116T100000", "RRULE:FREQ=DAILY");
    // Cut at the Nov 20 occurrence (10:00 LA): UNTIL lands one second before it.
    const cut = truncateRecurrenceIcs(series, "2026-11-20T18:00:00.000Z", false);
    expect(cut).not.toBeNull();
    expect(days(cut as string)).toEqual(["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"]);
    const allDay = toAllDay(cut as string);
    expect(allDay).toContain("RRULE:FREQ=DAILY;UNTIL=20261119");
    expect(days(allDay)).toEqual(["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"]);
  });

  it("with an UNTIL written in another zone", () => {
    const series = daily(
      "DTSTART;TZID=Europe/Berlin:20261116T100000",
      "RRULE:FREQ=DAILY;UNTIL=20261120T235959Z",
    );
    const before = days(series);
    expect(before.at(-1)).toBe("2026-11-20");
    expect(days(toAllDay(series))).toEqual(before);
  });

  it("keeps an UNTIL that is exactly an occurrence", () => {
    const series = daily(
      "DTSTART;TZID=America/Chicago:20261116T100000",
      "RRULE:FREQ=DAILY;UNTIL=20261120T160000Z",
    );
    expect(days(toAllDay(series)).at(-1)).toBe("2026-11-20");
  });
});

describe("updateMasterEventIcs keeps the rule's days in step with a moved start", () => {
  const series = (rrule: string, start = "20261118T100000") =>
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:w1",
      "DTSTAMP:20260101T000000Z",
      `DTSTART;TZID=America/Chicago:${start}`,
      `DTEND;TZID=America/Chicago:${start.replace("T10", "T11")}`,
      rrule,
      "SUMMARY:x",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
  /** The RRULE line with its parts sorted: their order carries no meaning. */
  const rule = (ics: string) => {
    const line = ics.split(/\r?\n/).find((l) => l.startsWith("RRULE:")) ?? "";
    return `RRULE:${line.slice(6).split(";").sort().join(";")}`;
  };
  const sorted = (r: string) => `RRULE:${r.slice(6).split(";").sort().join(";")}`;
  const RANGE = { start: "2026-11-01T00:00:00Z", end: "2027-03-01T00:00:00Z" };
  const weekdays = (ics: string) =>
    parseIcsEvents(ics, RANGE).map((e) =>
      new Date(e.start).toLocaleDateString("en-US", {
        timeZone: "America/Chicago",
        weekday: "short",
      }),
    );
  // Wed Nov 18 10:00 Chicago → Thu Nov 19 10:00 Chicago.
  const toThursday = {
    start: "2026-11-19T16:00:00.000Z",
    end: "2026-11-19T17:00:00.000Z",
    timezone: "America/Chicago",
  };

  it("moves a weekly BYDAY with the start", () => {
    const out = updateMasterEventIcs(series("RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=4"), toThursday);
    expect(rule(out)).toBe(sorted("RRULE:FREQ=WEEKLY;BYDAY=TH;COUNT=4"));
    expect(weekdays(out)).toEqual(["Thu", "Thu", "Thu", "Thu"]);
  });

  it("shifts every day of a multi-day weekly rule by the same amount", () => {
    const out = updateMasterEventIcs(series("RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4"), toThursday);
    expect(rule(out)).toBe(sorted("RRULE:FREQ=WEEKLY;BYDAY=TU,TH;COUNT=4"));
  });

  it("wraps around the week", () => {
    // Wed → Mon of the following week is +5 days: WE → MO.
    const out = updateMasterEventIcs(series("RRULE:FREQ=WEEKLY;BYDAY=WE,SA;COUNT=4"), {
      ...toThursday,
      start: "2026-11-23T16:00:00.000Z",
      end: "2026-11-23T17:00:00.000Z",
    });
    expect(rule(out)).toBe(sorted("RRULE:FREQ=WEEKLY;BYDAY=MO,TH;COUNT=4"));
  });

  it("keeps the ordinal of a monthly BYDAY (third Wednesday → third Thursday)", () => {
    const out = updateMasterEventIcs(series("RRULE:FREQ=MONTHLY;BYDAY=3WE;COUNT=3"), toThursday);
    expect(rule(out)).toBe(sorted("RRULE:FREQ=MONTHLY;BYDAY=3TH;COUNT=3"));
  });

  it("moves a BYMONTHDAY that names the start's day", () => {
    const out = updateMasterEventIcs(
      series("RRULE:FREQ=MONTHLY;BYMONTHDAY=18;COUNT=3"),
      toThursday,
    );
    expect(rule(out)).toBe(sorted("RRULE:FREQ=MONTHLY;BYMONTHDAY=19;COUNT=3"));
  });

  it("leaves a rule alone when only the time changes", () => {
    const out = updateMasterEventIcs(series("RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=4"), {
      start: "2026-11-18T17:00:00.000Z",
      end: "2026-11-18T18:00:00.000Z",
      timezone: "America/Chicago",
    });
    expect(rule(out)).toBe(sorted("RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=4"));
  });

  it("reads the weekday in the event's own zone, not UTC", () => {
    // 21:00 Wed → 21:00 Thu Chicago: both are the next day in UTC.
    const out = updateMasterEventIcs(
      series("RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=4", "20261118T210000"),
      {
        start: "2026-11-20T03:00:00.000Z",
        end: "2026-11-20T04:00:00.000Z",
        timezone: "America/Chicago",
      },
    );
    expect(rule(out)).toBe(sorted("RRULE:FREQ=WEEKLY;BYDAY=TH;COUNT=4"));
  });

  it("leaves a rule whose days never included the start's day", () => {
    // DTSTART on a Wednesday with BYDAY=FR: an odd rule, not ours to guess at.
    const out = updateMasterEventIcs(series("RRULE:FREQ=WEEKLY;BYDAY=FR;COUNT=4"), toThursday);
    expect(rule(out)).toBe(sorted("RRULE:FREQ=WEEKLY;BYDAY=FR;COUNT=4"));
  });

  it("does the same for an all-day series", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:w2",
      "DTSTAMP:20260101T000000Z",
      "DTSTART;VALUE=DATE:20261118",
      "DTEND;VALUE=DATE:20261119",
      "RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=4",
      "SUMMARY:x",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    expect(rule(updateMasterEventIcs(ics, { start: "2026-11-19", end: "2026-11-20" }))).toBe(
      sorted("RRULE:FREQ=WEEKLY;BYDAY=TH;COUNT=4"),
    );
  });
});

describe("moveRuleDays leaves alone what it can't move unambiguously (#175 review)", () => {
  const at = (date: string, rrule: string) =>
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:r1",
      "DTSTAMP:20260101T000000Z",
      `DTSTART;TZID=America/Chicago:${date}T090000`,
      `DTEND;TZID=America/Chicago:${date}T100000`,
      rrule,
      "SUMMARY:x",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
  const parts = (ics: string) => {
    const line = ics.split(/\r?\n/).find((l) => l.startsWith("RRULE:")) ?? "";
    return Object.fromEntries(
      line
        .slice(6)
        .split(";")
        .map((p) => p.split("=")),
    );
  };
  /** Moves the 09:00 Chicago start to `date` (CST, so 15:00Z). */
  const moveTo = (ics: string, date: string) =>
    updateMasterEventIcs(ics, {
      start: `${date}T15:00:00.000Z`,
      end: `${date}T16:00:00.000Z`,
      timezone: "America/Chicago",
    });
  const dates = (ics: string) =>
    parseIcsEvents(ics, { start: "2026-11-01T00:00:00Z", end: "2028-01-01T00:00:00Z" }).map((e) =>
      new Date(e.start).toLocaleDateString("en-CA", { timeZone: "America/Chicago" }),
    );

  it("keeps an every-weekday rule when its start moves to another weekday", () => {
    const out = moveTo(
      at("20261116", "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;COUNT=8"),
      "2026-11-17",
    );
    expect(parts(out).BYDAY).toBe("MO,TU,WE,TH,FR");
    expect(dates(out)).not.toContain("2026-11-21"); // no Saturday
  });

  it("keeps a last-weekday (BYSETPOS) rule", () => {
    const out = moveTo(
      at("20261130", "RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3"),
      "2026-12-01",
    );
    expect(parts(out).BYDAY).toBe("MO,TU,WE,TH,FR");
  });

  it("never turns a shifted day of the month into a count from the end", () => {
    const a = moveTo(at("20270131", "RRULE:FREQ=MONTHLY;BYMONTHDAY=15,31;COUNT=6"), "2027-02-01");
    expect(parts(a).BYMONTHDAY).not.toMatch(/-/);
    const b = moveTo(at("20261115", "RRULE:FREQ=MONTHLY;BYMONTHDAY=1,15;COUNT=6"), "2026-12-01");
    expect(parts(b).BYMONTHDAY).not.toMatch(/-/);
  });

  it("recomputes an ordinal from the new date", () => {
    // Sat Nov 7 (1st Saturday) → Sun Nov 8, the 2nd Sunday.
    const a = moveTo(at("20261107", "RRULE:FREQ=MONTHLY;BYDAY=1SA;COUNT=4"), "2026-11-08");
    expect(parts(a).BYDAY).toBe("2SU");
    expect(dates(a)[0]).toBe("2026-11-08");
    // 3rd Wednesday Nov 18 → Nov 25, the 4th Wednesday.
    const b = moveTo(at("20261118", "RRULE:FREQ=MONTHLY;BYDAY=3WE;COUNT=4"), "2026-11-25");
    expect(parts(b).BYDAY).toBe("4WE");
    expect(dates(b)[0]).toBe("2026-11-25");
    // Last Friday Nov 27 → last Monday Nov 30.
    const c = moveTo(at("20261127", "RRULE:FREQ=MONTHLY;BYDAY=-1FR;COUNT=4"), "2026-11-30");
    expect(parts(c).BYDAY).toBe("-1MO");
  });

  it("moves a yearly rule's month with its date", () => {
    const out = moveTo(
      at("20270131", "RRULE:FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=31;COUNT=3"),
      "2027-02-01",
    );
    expect(parts(out)).toMatchObject({ BYMONTH: "2", BYMONTHDAY: "1" });
    expect(dates(out)).toEqual(["2027-02-01"]); // COUNT 3 runs past the range end
  });
});

describe("moveSeriesSlots follows the series into a new zone", () => {
  const RANGE = { start: "2027-01-01T00:00:00Z", end: "2027-06-01T00:00:00Z" };
  const ics = (tz: string) =>
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:z1",
      "DTSTAMP:20260101T000000Z",
      `DTSTART;TZID=${tz}:20270104T090000`,
      `DTEND;TZID=${tz}:20270104T100000`,
      "RRULE:FREQ=WEEKLY;COUNT=20",
      `EXDATE;TZID=${tz}:20270322T090000`,
      "SUMMARY:x",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
  const move = (src: string) =>
    updateMasterEventIcs(src, {
      start: "2027-01-04T16:00:00.000Z", // 10:00 Chicago
      end: "2027-01-04T17:00:00.000Z",
      timezone: "America/Chicago",
    });

  it("moves an unknown-zone (floating) series' exclusions into the new zone", () => {
    const out = move(ics("Foo/Bar"));
    expect(out).toContain("EXDATE;TZID=America/Chicago:20270322T100000");
    const occ = parseIcsEvents(out, RANGE, "America/Chicago");
    expect(occ).toHaveLength(19);
    expect(occ.some((e) => e.start.startsWith("2027-03-22"))).toBe(false);
  });

  it("moves a zoned series' exclusions with it when the zone changes", () => {
    const out = move(ics("Europe/London"));
    expect(out).toContain("EXDATE;TZID=America/Chicago:20270322T100000");
    expect(parseIcsEvents(out, RANGE)).toHaveLength(19);
  });
});

describe("a zoned series made all-day, the night before a DST change (#193)", () => {
  it("excludes the day a UTC-form exclusion falls on in the series' zone", () => {
    // Daily 23:30 Chicago. 05:30Z on 14 March 2027 is 23:30 CST on the 13th,
    // just before the spring-forward at 08:00Z.
    const series = generateEventIcs({
      title: "Late",
      start: "2027-03-12T05:30:00.000Z",
      end: "2027-03-12T06:00:00.000Z",
      uid: "dst-eve@pim-core",
      recurrenceRule: "FREQ=DAILY;COUNT=3",
      timezone: "America/Chicago",
    }).replace("RRULE:FREQ=DAILY;COUNT=3", "RRULE:FREQ=DAILY;COUNT=3\r\nEXDATE:20270314T053000Z");
    expect(series).toContain("DTSTART;TZID=America/Chicago:20270311T233000");
    const allDay = updateMasterEventIcs(series, {
      start: "2027-03-11T00:00:00.000Z",
      end: "2027-03-12T00:00:00.000Z",
      allDay: true,
    });
    expect(allDay).toContain("EXDATE;VALUE=DATE:20270313");
  });
});
