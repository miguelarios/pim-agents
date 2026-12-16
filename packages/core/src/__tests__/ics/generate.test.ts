// packages/core/src/__tests__/ics/generate.test.ts
import ICAL from "ical.js";
import { describe, expect, it } from "vitest";
import "../../ics/_tz-init.js";
import { convertToZone } from "../../ics/_shared.js";
import { IcsGenerateError } from "../../ics/errors.js";
import { generateEventIcs, generateVTimezoneIcs, toIcalTime } from "../../ics/generate.js";
import { parseIcsEvents } from "../../ics/parse-events.js";

describe("generateEventIcs — basic round-trip", () => {
  it("emits VCALENDAR/VEVENT and round-trips through parseIcsEvents", () => {
    const ics = generateEventIcs({
      title: "Team standup",
      start: "2026-05-01T13:00:00.000Z",
      end: "2026-05-01T13:30:00.000Z",
      uid: "round-trip-test@pim-core",
    });
    expect(ics).toContain("BEGIN:VCALENDAR");
    expect(ics).toContain("BEGIN:VEVENT");
    expect(ics).toContain("UID:round-trip-test@pim-core");
    const parsed = parseIcsEvents(ics);
    expect(parsed.length).toBe(1);
    expect(parsed[0].uid).toBe("round-trip-test@pim-core");
    expect(parsed[0].title).toBe("Team standup");
    expect(parsed[0].start).toBe("2026-05-01T13:00:00.000Z");
    expect(parsed[0].end).toBe("2026-05-01T13:30:00.000Z");
  });

  it("emits attendees and organizer", () => {
    const ics = generateEventIcs({
      title: "Sync",
      start: "2026-05-01T13:00:00.000Z",
      end: "2026-05-01T13:30:00.000Z",
      uid: "attendees-test@pim-core",
      organizer: { email: "alice@example.com", name: "Alice Smith" },
      attendees: [{ email: "bob@example.com" }, { email: "carol@example.com" }],
    });
    expect(ics).toContain("ORGANIZER");
    expect(ics).toContain("alice@example.com");
    expect(ics).toMatch(/ATTENDEE.*bob@example\.com/);
    expect(ics).toMatch(/ATTENDEE.*carol@example\.com/);
  });

  it("emits a valid RRULE", () => {
    const ics = generateEventIcs({
      title: "Recurring",
      start: "2026-05-01T13:00:00.000Z",
      end: "2026-05-01T13:30:00.000Z",
      uid: "rrule-test@pim-core",
      recurrenceRule: "FREQ=WEEKLY;BYDAY=FR",
    });
    expect(ics).toContain("RRULE:FREQ=WEEKLY;BYDAY=FR");
  });

  it("throws IcsGenerateError on invalid RRULE", () => {
    expect(() =>
      generateEventIcs({
        title: "Bad",
        start: "2026-05-01T13:00:00.000Z",
        end: "2026-05-01T13:30:00.000Z",
        recurrenceRule: "BAD-RULE",
      }),
    ).toThrow(IcsGenerateError);
  });

  it("throws IcsGenerateError when attendees provided without organizer", () => {
    expect(() =>
      generateEventIcs({
        title: "Bad",
        start: "2026-05-01T13:00:00.000Z",
        end: "2026-05-01T13:30:00.000Z",
        attendees: [{ email: "bob@example.com" }],
      }),
    ).toThrow(IcsGenerateError);
  });

  it("throws IcsGenerateError on invalid date", () => {
    expect(() =>
      generateEventIcs({
        title: "Bad",
        start: "not-a-date",
        end: "2026-05-01T13:30:00.000Z",
      }),
    ).toThrow(IcsGenerateError);
  });
});

describe("generateEventIcs — categories and alarms round-trip", () => {
  it("writes one CATEGORIES value per category, not one escaped value", () => {
    const ics = generateEventIcs({
      title: "Tagged",
      start: "2026-05-01T13:00:00.000Z",
      end: "2026-05-01T13:30:00.000Z",
      uid: "categories@pim-core",
      categories: ["Work", "Sync"],
    });
    expect(ics).toContain("CATEGORIES:Work,Sync");
    expect(ics).not.toContain("\\,");
    expect(parseIcsEvents(ics)[0].categories).toEqual(["Work", "Sync"]);
  });

  it("escapes a comma inside a single category name", () => {
    const ics = generateEventIcs({
      title: "Tagged",
      start: "2026-05-01T13:00:00.000Z",
      end: "2026-05-01T13:30:00.000Z",
      uid: "categories-comma@pim-core",
      categories: ["Smith, Jane"],
    });
    expect(parseIcsEvents(ics)[0].categories).toEqual(["Smith, Jane"]);
  });

  it("writes DISPLAY alarms described by the event title", () => {
    const ics = generateEventIcs({
      title: "Reminded",
      start: "2026-05-01T13:00:00.000Z",
      end: "2026-05-01T13:30:00.000Z",
      uid: "alarms@pim-core",
      alarms: [
        { type: "relative", trigger: -600 },
        { type: "absolute", trigger: "2026-05-01T12:00:00.000Z" },
      ],
    });
    expect(ics).toContain("TRIGGER:-PT10M");
    expect(ics).toContain("TRIGGER;VALUE=DATE-TIME:20260501T120000Z");
    expect(ics).toContain("DESCRIPTION:Reminded");
    expect(parseIcsEvents(ics)[0].alarms).toHaveLength(2);
  });
});

describe("generateVTimezoneIcs", () => {
  it("wraps the zone's VTIMEZONE in a VCALENDAR", () => {
    const ics = generateVTimezoneIcs("America/Chicago")!;
    expect(ics).toContain("BEGIN:VCALENDAR");
    expect(ics).toContain("BEGIN:VTIMEZONE");
    expect(ics).toContain("TZID:America/Chicago");
    expect(ics).toContain("END:VCALENDAR");
  });

  it("returns null for a zone it does not know", () => {
    expect(generateVTimezoneIcs("Mars/Olympus_Mons")).toBeNull();
  });
});

describe("generateEventIcs — shared VTIMEZONE", () => {
  it("keeps the VTIMEZONE in a calendar built earlier when another is built for the same zone", () => {
    const zone = ICAL.TimezoneService.get("America/Chicago")!;
    // Simulate the old behaviour's hazard: hold a component that shares the
    // service's zone object, then generate an event for the same zone.
    const shared = new ICAL.Component(["vcalendar", [], []]);
    shared.addSubcomponent(zone.component!);
    generateEventIcs({
      title: "Zoned",
      start: "2026-05-01T13:00:00.000Z",
      end: "2026-05-01T13:30:00.000Z",
      uid: "shared-zone@pim-core",
      timezone: "America/Chicago",
    });
    expect(shared.toString()).toContain("BEGIN:VTIMEZONE");
  });
});

describe("toIcalTime — the hours before a DST change (#193)", () => {
  const local = (iso: string, tz: string) => toIcalTime(iso, false, tz).toString();

  it("writes the evening before spring-forward in standard time", () => {
    // 05:30Z on 14 March 2027 is 23:30 CST on the 13th; the change is at 08:00Z.
    expect(local("2027-03-14T05:30:00.000Z", "America/Chicago")).toBe("2027-03-13T23:30:00");
    const ics = generateEventIcs({
      title: "x",
      start: "2027-03-14T05:30:00.000Z",
      end: "2027-03-14T06:30:00.000Z",
      timezone: "America/Chicago",
    });
    expect(ics).toContain("DTSTART;TZID=America/Chicago:20270313T233000");
    expect(ics).toContain("DTEND;TZID=America/Chicago:20270314T003000");
    expect(parseIcsEvents(ics)[0].start).toBe("2027-03-14T05:30:00.000Z");
  });

  it("writes the evening before fall-back in daylight time", () => {
    // 05:30Z on 7 November 2027 is 00:30 CDT; the change is at 07:00Z.
    expect(local("2027-11-07T05:30:00.000Z", "America/Chicago")).toBe("2027-11-07T00:30:00");
    // The first 01:30 is still daylight time; RFC 5545 reads an ambiguous
    // 01:30 as that first one.
    expect(local("2027-11-07T06:30:00.000Z", "America/Chicago")).toBe("2027-11-07T01:30:00");
  });

  it("never writes a wall time that the spring-forward skips", () => {
    expect(local("2027-03-14T07:30:00.000Z", "America/Chicago")).toBe("2027-03-14T01:30:00");
    expect(local("2027-03-14T08:00:00.000Z", "America/Chicago")).toBe("2027-03-14T03:00:00");
  });

  it("matches the runtime's own wall clock around every 2027 change, and daily between", () => {
    const zones = [
      "America/Chicago",
      "America/Adak",
      "America/St_Johns",
      "Europe/Berlin",
      "Australia/Lord_Howe",
      "Pacific/Chatham",
    ];
    const HOUR = 3_600_000;
    const mismatches: string[] = [];
    for (const tz of zones) {
      const fmt = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      const wall = (ms: number) => {
        const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
        return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
      };
      const check = (ms: number) => {
        const iso = new Date(ms).toISOString();
        const got = local(iso, tz);
        const want = wall(ms);
        if (got !== want) mismatches.push(`${tz} ${iso}: ${got}, want ${want}`);
      };
      const offset = (ms: number) => Date.parse(`${wall(ms)}Z`) - ms;
      for (let day = Date.UTC(2027, 0, 1); day < Date.UTC(2028, 0, 1); day += 24 * HOUR) {
        check(day + 12 * HOUR);
        if (offset(day) === offset(day + 24 * HOUR)) continue;
        // A change falls in this UTC day: every 15 minutes, from 14 hours
        // either side, covers the whole window where the zone's offset and
        // the UTC wall clock disagree about which side of it they're on.
        for (let ms = day - 14 * HOUR; ms < day + 38 * HOUR; ms += 15 * 60_000) check(ms);
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
  });
});

describe("convertToZone", () => {
  it("relabels a floating time instead of reading it as UTC", () => {
    const floating = ICAL.Time.fromDateTimeString("2027-03-14T10:00:00");
    const chicago = ICAL.TimezoneService.get("America/Chicago") as ICAL.Timezone;
    expect(convertToZone(floating, chicago).toString()).toBe("2027-03-14T10:00:00");
  });
});
