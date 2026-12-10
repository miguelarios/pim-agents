import ICAL from "ical.js";
import { describe, expect, it } from "vitest";
import { generateEventIcs, generateVTimezoneIcs, parseIcsEvents } from "../../ics/index.js";
import { intlVtimezone } from "../../ics/intl-zones.js";

const MINUTE = 60_000;

const formats = new Map<string, Intl.DateTimeFormat>();

/** Intl's wall clock and UTC offset (minutes) for `tzid` at `ms`. */
function intlAt(tzid: string, ms: number) {
  let fmt = formats.get(tzid);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tzid,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    formats.set(tzid, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(ms).map((x) => [x.type, Number(x.value)]));
  const offset = Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - ms) / MINUTE);
  return { p, offset };
}

describe("time zones come from the runtime's own data (#177)", () => {
  it("writes America/Vancouver with the runtime's own offset", () => {
    // tz 2026e has Vancouver on −07:00 all year from March 2026, so 18:00Z is
    // 11:00; the old bundled rules wrote 10:00 (−08:00). Older Node releases
    // ship older tz data and still say −08:00, and then 10:00 is right: what
    // matters is agreeing with the runtime, whichever data it has.
    const { p } = intlAt("America/Vancouver", Date.UTC(2027, 0, 15, 18));
    const pad = (n: number) => String(n).padStart(2, "0");
    const local = `${p.year}${pad(p.month)}${pad(p.day)}T${pad(p.hour)}${pad(p.minute)}00`;
    const ics = generateEventIcs({
      title: "x",
      start: "2027-01-15T18:00:00.000Z",
      end: "2027-01-15T19:00:00.000Z",
      timezone: "America/Vancouver",
    });
    expect(ics).toContain(`DTSTART;TZID=America/Vancouver:${local}`);
    const [event] = parseIcsEvents(
      ics,
      { start: "2027-01-15T00:00:00Z", end: "2027-01-16T00:00:00Z" },
      "UTC",
    );
    expect(event.start).toBe("2027-01-15T18:00:00.000Z");
  });

  it("resolves names the bundled set lacked, and refuses non-IANA spellings", () => {
    expect(ICAL.TimezoneService.has("Europe/Kyiv")).toBe(true);
    expect(generateVTimezoneIcs("Europe/Kyiv")).toContain("TZID:Europe/Kyiv");
    for (const name of ["europe/london", "Central Standard Time", "+05:00", "Foo/Bar"]) {
      expect(ICAL.TimezoneService.get(name), name).toBeUndefined();
      expect(generateVTimezoneIcs(name), name).toBeNull();
    }
  });

  it("states a still-current rule once, as an open-ended RRULE", () => {
    const vtz = intlVtimezone("America/Chicago") ?? "";
    expect(vtz).toContain(
      "DTSTART:20070311T020000\r\nTZOFFSETFROM:-0600\r\nTZOFFSETTO:-0500\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU\r\n",
    );
    expect(vtz).toContain(
      "DTSTART:20071104T020000\r\nTZOFFSETFROM:-0500\r\nTZOFFSETTO:-0600\r\nRRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU\r\n",
    );
    // Years before 2007 are bounded, not left to run on.
    expect(vtz).toMatch(/BYMONTH=4;BYDAY=1SU;UNTIL=20060402T080000Z/);
  });

  // The 39 zones the issue found disagreeing, where named there, plus zones
  // with unusual rules: last-week and fixed-date rules, Ramadan suspensions,
  // half-hour DST, quarter-hour offsets, southern-hemisphere DST.
  const zones = [
    "Africa/Cairo",
    "Africa/Casablanca",
    "America/Asuncion",
    "America/Chihuahua",
    "America/Dawson",
    "America/Edmonton",
    "America/Vancouver",
    "America/Winnipeg",
    "America/Mexico_City",
    "America/Sao_Paulo",
    "Asia/Jerusalem",
    "America/Santiago",
    "America/Chicago",
    "America/Adak",
    "Europe/London",
    "Asia/Tehran",
    "Asia/Hebron",
    "Asia/Kathmandu",
    "Australia/Lord_Howe",
    "Pacific/Chatham",
    "EST",
    "Etc/GMT+5",
  ];

  /** Sampled instants in [from, to) where `tzid`'s definition disagrees with Intl. */
  function mismatches(tzid: string, from: number, to: number): string[] {
    const zone = ICAL.TimezoneService.get(tzid);
    expect(zone).toBeDefined();
    const found: string[] = [];
    const step = 5 * 86_400_000 + 7 * 3_600_000 + 17 * MINUTE;
    for (let ms = from; ms < to; ms += step) {
      const { p, offset } = intlAt(tzid, ms);
      // Near a change a wall time can be ambiguous or skipped; changes
      // themselves are checked by the samples either side.
      if (
        intlAt(tzid, ms - 3 * 3_600_000).offset !== offset ||
        intlAt(tzid, ms + 3 * 3_600_000).offset !== offset
      )
        continue;
      const local = new ICAL.Time(
        { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute, second: 0 },
        zone,
      );
      if (local.toUnixTime() * 1000 !== ms - (ms % MINUTE)) found.push(new Date(ms).toISOString());
    }
    return found;
  }

  it.each(zones)("%s agrees with Intl from 1970 to 2050", (tzid) => {
    expect(mismatches(tzid, Date.UTC(1970, 0, 2), Date.UTC(2050, 0, 1))).toEqual([]);
  });

  // Past the scan window, a rule still in force carries on. The southern
  // hemisphere is the case to watch: its DST starts late in one year and ends
  // in the next, so the window's last start must still read as DST.
  it.each([
    "Australia/Sydney",
    "Australia/Lord_Howe",
    "Pacific/Auckland",
    "America/Santiago", // first Sunday on or after the 2nd
    "Asia/Jerusalem", // Friday before the last Sunday
    "America/Nuuk", // Saturday before the last Sunday, in local time
    "America/Chicago",
    "Europe/London",
  ])("%s keeps its current rules after 2050", (tzid) => {
    expect(mismatches(tzid, Date.UTC(2049, 6, 1), Date.UTC(2075, 0, 1))).toEqual([]);
  });
});
