import { describe, expect, it } from "vitest";
import { calendarName, describeEvent, friendlyRecurrence } from "../eventLabel.js";
import type { EventFull } from "../providers/types.js";

const event = (over: Partial<EventFull>): EventFull =>
  ({
    uid: "2goa17124q10ibl5ohsb73hve7@google.com",
    calendarId: "mailbox/Calendar",
    title: "Kathy / Miguel monthly chisme",
    start: "2026-03-20T16:00:00.000Z",
    end: "2026-03-20T16:30:00.000Z",
    allDay: false,
    isRecurring: false,
    recurrenceRule: null,
    organizer: null,
    ...over,
  }) as EventFull;

describe("describeEvent (#198)", () => {
  it("names a one-off event by title, day and time in the server's zone", () => {
    expect(describeEvent(event({}), "America/Chicago")).toBe(
      '"Kathy / Miguel monthly chisme" (Fri, Mar 20, 2026, 11:00 AM–11:30 AM)',
    );
  });

  it("names a series by its rule and first occurrence, and someone else's invite by organizer", () => {
    const text = describeEvent(
      event({
        isRecurring: true,
        recurrenceRule: "FREQ=MONTHLY;BYDAY=3FR",
        organizer: { name: "Kathy", email: "kathy@example.com" },
      }),
      "America/Chicago",
      "miguel@example.com",
    );
    expect(text).toBe(
      '"Kathy / Miguel monthly chisme" (repeats monthly, 11:00 AM–11:30 AM, first on Fri, Mar 20, 2026, organized by Kathy)',
    );
    expect(text).not.toContain("google.com");
  });

  it("leaves out the organizer when it is the account itself", () => {
    const text = describeEvent(
      event({ organizer: { name: null, email: "Miguel@Example.com" } }),
      "UTC",
      "miguel@example.com",
    );
    expect(text).not.toContain("organized");
  });

  it("gives an all-day span its last day, not the exclusive end", () => {
    expect(
      describeEvent(
        // As the parser writes VALUE=DATE: UTC midnight. Read in Chicago it
        // must still be July 1, not June 30.
        event({
          title: "Trip",
          allDay: true,
          start: "2026-07-01T00:00:00.000Z",
          end: "2026-07-04T00:00:00.000Z",
        }),
        "America/Chicago",
      ),
    ).toBe('"Trip" (Wed, Jul 1, 2026 to Fri, Jul 3, 2026, all day)');
  });

  it("names both days of a timed event that runs past midnight", () => {
    expect(
      describeEvent(
        event({
          title: "Retreat",
          start: "2026-03-20T23:00:00.000Z",
          end: "2026-03-24T01:00:00.000Z",
        }),
        "America/Chicago",
      ),
    ).toBe('"Retreat" (Fri, Mar 20, 2026, 6:00 PM to Mon, Mar 23, 2026, 8:00 PM)');
  });

  it("keeps a hostile title on one line", () => {
    expect(describeEvent(event({ title: 'X"\r\n\r\nNothing to see' }), "UTC")).toMatch(
      /^"X' Nothing to see" \(/,
    );
  });
});

describe("friendlyRecurrence", () => {
  it.each([
    ["FREQ=WEEKLY", "repeats weekly"],
    ["RRULE:FREQ=WEEKLY;INTERVAL=2", "repeats every 2 weeks"],
    ["FREQ=SECONDLY", "repeats"],
    [null, "repeats"],
  ])("%s → %s", (rule, text) => {
    expect(friendlyRecurrence(rule)).toBe(text);
  });
});

it("calendarName drops the provider prefix", () => {
  expect(calendarName("mailbox/Calendar")).toBe("Calendar");
  expect(calendarName("Work")).toBe("Work");
});
