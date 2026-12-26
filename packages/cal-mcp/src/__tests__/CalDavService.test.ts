import * as v from "valibot";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CalDavService, buildCanonicalHref, mergeFreeBusy } from "../services/CalDavService.js";
import { calendarListSchema } from "../tools/calendarSchemas.js";

// Mock tsdav — same pattern as card-mcp
vi.mock("tsdav", () => {
  const mockClient = {
    login: vi.fn().mockResolvedValue(undefined),
    fetchCalendars: vi.fn().mockResolvedValue([
      {
        displayName: "Work",
        url: "/caldav/work/",
        ctag: "ctag-1",
        components: ["VEVENT"],
      },
      {
        displayName: "Personal",
        url: "/caldav/personal/",
        ctag: "ctag-2",
        components: ["VEVENT"],
      },
    ]),
    fetchCalendarObjects: vi.fn().mockResolvedValue([]),
    createCalendarObject: vi.fn().mockResolvedValue({ ok: true }),
    updateCalendarObject: vi.fn().mockResolvedValue({ ok: true }),
    deleteCalendarObject: vi.fn().mockResolvedValue({ ok: true }),
    propfind: vi.fn().mockResolvedValue([]),
    davRequest: vi.fn().mockResolvedValue([{ status: 201, statusText: "Created" }]),
    deleteObject: vi.fn().mockResolvedValue({ status: 204, statusText: "No Content" }),
    // Populated by login() on a real client; the calendar-home-set.
    account: { homeUrl: "https://dav.mailbox.org/caldav/" },
  };
  return {
    DAVClient: vi.fn().mockImplementation(() => mockClient),
    __mockClient: mockClient,
  };
});

// Mock ical helpers
vi.mock("@miguelarios/pim-core/ics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@miguelarios/pim-core/ics")>()),
  parseIcsEvents: vi.fn().mockReturnValue([]),
  generateEventIcs: vi.fn().mockReturnValue("BEGIN:VCALENDAR\nEND:VCALENDAR"),
}));

// Mock the persistent URL cache so tests are deterministic and don't touch the
// user's real cache file. Each test gets a fresh empty cache.
vi.mock("../services/urlCache.js", () => {
  const store = new Map<string, { url: string; etag?: string }>();
  return {
    getCachedObject: vi.fn(
      (calendarId: string, uid: string) => store.get(`${calendarId}::${uid}`) ?? null,
    ),
    setCachedObject: vi.fn(
      (calendarId: string, uid: string, obj: { url: string; etag?: string }) => {
        store.set(`${calendarId}::${uid}`, obj);
      },
    ),
    setCachedObjects: vi.fn(
      (calendarId: string, objects: Map<string, { url: string; etag?: string }>) => {
        for (const [uid, obj] of objects) store.set(`${calendarId}::${uid}`, obj);
      },
    ),
    deleteCachedObject: vi.fn((calendarId: string, uid: string) => {
      store.delete(`${calendarId}::${uid}`);
    }),
    moveCachedCalendar: vi.fn((oldId: string, newId: string) => {
      if (oldId === newId) return;
      for (const key of [...store.keys()]) {
        if (!key.startsWith(`${oldId}::`)) continue;
        const uid = key.slice(oldId.length + 2);
        const value = store.get(key)!;
        if (!store.has(`${newId}::${uid}`)) store.set(`${newId}::${uid}`, value);
        store.delete(key);
      }
    }),
    purgeCachedCalendar: vi.fn((calendarId: string) => {
      for (const key of [...store.keys()]) {
        if (key.startsWith(`${calendarId}::`)) store.delete(key);
      }
    }),
    __urlCacheStore: store,
  };
});

const TEST_CONFIG = {
  accounts: [
    {
      id: "mailbox",
      url: "https://dav.mailbox.org/caldav/",
      username: "user@example.com",
      password: "secret-1",
    },
    {
      id: "nextcloud",
      url: "https://cloud.example.com/remote.php/dav/calendars/miguel/",
      username: "miguel",
      password: "secret-2",
    },
  ],
};

describe("CalDavService", () => {
  let service: CalDavService;

  beforeAll(() => {
    vi.stubEnv("TZ", "UTC");
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    // Reset the mocked URL cache between tests
    const mod = (await import("../services/urlCache.js")) as unknown as {
      __urlCacheStore: Map<string, unknown>;
    };
    mod.__urlCacheStore.clear();
    service = new CalDavService(TEST_CONFIG);
  });

  describe("listReachableCalendars (#127)", () => {
    /** Node's fetch hides the socket error in `cause`, as on an unreachable LAN host. */
    const unreachable = () =>
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect EHOSTUNREACH"), { code: "EHOSTUNREACH" }),
      });

    it("lists the reachable providers and names the one that failed", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      // Accounts log in in config order: mailbox, then nextcloud.
      __mockClient.login.mockResolvedValueOnce(undefined).mockRejectedValueOnce(unreachable());

      const { calendars, unavailable } = await service.listReachableCalendars();

      expect(calendars.map((c) => c.calendarId)).toEqual(["mailbox/Work", "mailbox/Personal"]);
      expect(unavailable).toHaveLength(1);
      expect(unavailable[0].provider).toBe("nextcloud");
      expect(unavailable[0].error).toContain("fetch failed");
    });

    it("asks every provider at once, and keeps the configured order", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      let first: () => void = () => {};
      __mockClient.login
        .mockReturnValueOnce(
          new Promise<void>((resolve) => {
            first = resolve;
          }),
        )
        // The second provider answers before the first: a sequential listing would hang here.
        .mockImplementationOnce(async () => first());
      const { calendars } = await service.listReachableCalendars();
      expect(calendars.map((c) => c.source)).toEqual([
        "mailbox",
        "mailbox",
        "nextcloud",
        "nextcloud",
      ]);
    });

    it("listCalendars names the first configured provider when several fail", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      let fail: (error: Error) => void = () => {};
      __mockClient.login
        .mockReturnValueOnce(
          new Promise((_, reject) => {
            fail = reject;
          }),
        )
        .mockImplementationOnce(async () => {
          fail(unreachable());
          throw unreachable();
        });
      await expect(service.listCalendars()).rejects.toThrow(/"mailbox"/);
    });

    it("reports nothing unavailable when every provider answers", async () => {
      const { calendars, unavailable } = await service.listReachableCalendars();
      expect(calendars).toHaveLength(4);
      expect(unavailable).toEqual([]);
    });

    it("throws when no provider is reachable, as a single-provider setup always did", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.login.mockRejectedValueOnce(unreachable()).mockRejectedValueOnce(unreachable());
      await expect(service.listReachableCalendars()).rejects.toThrow("fetch failed");
    });

    it("retries a provider that failed once on the next listing", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.login.mockResolvedValueOnce(undefined).mockRejectedValueOnce(unreachable());
      await service.listReachableCalendars();
      const { unavailable } = await service.listReachableCalendars();
      expect(unavailable).toEqual([]);
      // mailbox logs in once and is cached; nextcloud fails, is not cached,
      // and logs in again on the second listing.
      expect(__mockClient.login).toHaveBeenCalledTimes(3);
    });

    it("names the provider without changing the error it was given", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const original = unreachable();
      __mockClient.login.mockResolvedValueOnce(undefined).mockRejectedValueOnce(original);
      const err = await service.listCalendars().catch((e) => e);
      expect(err.message).toMatch(/^Calendar provider "nextcloud": fetch failed/);
      expect(original.message).toBe("fetch failed");
    });

    it("listCalendars still fails on any unreachable provider, naming it", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.login.mockResolvedValueOnce(undefined).mockRejectedValueOnce(unreachable());
      await expect(service.listCalendars()).rejects.toThrow(/nextcloud.*fetch failed/);
    });
  });

  describe("listCalendars", () => {
    it("fetches calendars from all providers and returns provider-prefixed IDs", async () => {
      const calendars = await service.listCalendars();
      expect(calendars).toHaveLength(4);

      const mailboxCals = calendars.filter((c) => c.calendarId.startsWith("mailbox/"));
      expect(mailboxCals).toHaveLength(2);
      expect(mailboxCals[0].calendarId).toBe("mailbox/Work");
      expect(mailboxCals[0].displayName).toBe("Work");
      expect(mailboxCals[0].source).toBe("mailbox");
      expect(mailboxCals[0].color).toBeNull();
      expect(mailboxCals[0].readOnly).toBe(false);

      const ncCals = calendars.filter((c) => c.calendarId.startsWith("nextcloud/"));
      expect(ncCals).toHaveLength(2);
    });

    it("coerces a numeric ctag to a string (#94)", async () => {
      // Nextcloud answers <getctag>1305</getctag>, which tsdav parses as a number.
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchCalendars.mockResolvedValueOnce([
        { displayName: "Work", url: "/cal/work/", ctag: 1305 },
        { displayName: "Zero", url: "/cal/zero/", ctag: 0 },
        { displayName: "None", url: "/cal/none/" },
        { displayName: "Empty", url: "/dav/empty/", ctag: {} },
      ]);
      const calendars = await service.listCalendars();
      const mailbox = calendars.filter((c) => c.source === "mailbox");
      expect(mailbox.map((c) => c.ctag)).toEqual(["1305", "0", undefined, undefined]);
      expect(mailbox[2]).not.toHaveProperty("ctag");
      expect(mailbox[3]).not.toHaveProperty("ctag");
      expect(() => v.parse(calendarListSchema, { calendars })).not.toThrow();
    });

    it("creates DAVClient with correct config per provider", async () => {
      const { DAVClient } = await import("tsdav");
      await service.listCalendars();

      expect(DAVClient).toHaveBeenCalledTimes(2);
      expect(DAVClient).toHaveBeenCalledWith(
        expect.objectContaining({
          serverUrl: "https://dav.mailbox.org/caldav/",
          credentials: {
            username: "user@example.com",
            password: "secret-1",
          },
          authMethod: "Basic",
          defaultAccountType: "caldav",
        }),
      );
      expect(DAVClient).toHaveBeenCalledWith(
        expect.objectContaining({
          serverUrl: "https://cloud.example.com/remote.php/dav/calendars/miguel/",
        }),
      );
    });

    it("returns readOnly: false when privilege set includes write", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.propfind.mockResolvedValue([
        {
          props: {
            currentUserPrivilegeSet: {
              privilege: [{ write: {} }, { read: {} }],
            },
          },
        },
      ]);

      const calendars = await service.listCalendars();
      const workCal = calendars.find((c) => c.displayName === "Work");
      expect(workCal?.readOnly).toBe(false);
    });

    it("returns readOnly: true when privilege set lacks write", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.propfind.mockResolvedValue([
        {
          props: {
            currentUserPrivilegeSet: {
              privilege: [{ read: {} }],
            },
          },
        },
      ]);

      const calendars = await service.listCalendars();
      // All calendars from this provider should be readOnly
      expect(calendars.every((c) => c.readOnly)).toBe(true);
    });

    it("asks tsdav for the timezone-id and order properties too (#46)", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      await service.listCalendars();
      const [params] = __mockClient.fetchCalendars.mock.calls[0];
      expect(params.props).toMatchObject({
        "c:calendar-timezone": {},
        "c:calendar-timezone-id": {},
        "ca:calendar-order": {},
        "d:displayname": {},
      });
      expect(params.projectedProps).toMatchObject({
        calendarTimezoneId: true,
        calendarOrder: true,
      });
    });

    it("reports description, timezone and order where the provider sends them (#46)", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchCalendars.mockResolvedValueOnce([
        {
          displayName: "Work",
          url: "/caldav/work/",
          description: "Team calendar",
          // RFC 4791 form: a VTIMEZONE blob; no RFC 7809 id.
          timezone:
            "BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nTZID:America/Chicago\r\nEND:VTIMEZONE\r\nEND:VCALENDAR",
          projectedProps: { calendarOrder: "2" },
          components: ["VEVENT"],
        },
        {
          displayName: "Personal",
          url: "/caldav/personal/",
          description: "",
          timezone: "",
          // RFC 7809 form wins when both are sent.
          projectedProps: { calendarTimezoneId: "Europe/Berlin", calendarOrder: 0 },
          components: ["VEVENT"],
        },
        {
          displayName: "Bare",
          url: "/caldav/bare/",
          components: ["VEVENT"],
        },
      ]);

      const calendars = await service.listCalendars();
      const byName = Object.fromEntries(
        calendars.filter((c) => c.source === "mailbox").map((c) => [c.displayName, c]),
      );
      expect(byName.Work).toMatchObject({
        description: "Team calendar",
        timezone: "America/Chicago",
        order: 2,
      });
      expect(byName.Personal).toMatchObject({
        description: null,
        timezone: "Europe/Berlin",
        order: 0,
      });
      expect(byName.Bare).toMatchObject({ description: null, timezone: null, order: null });
    });

    it("reads the privileges from the listing, and asks only for calendars without them", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const cal = (name: string, privileges?: unknown) => ({
        displayName: name,
        url: `/caldav/${name}/`,
        ...(privileges === undefined
          ? {}
          : { projectedProps: { currentUserPrivilegeSet: privileges } }),
      });
      __mockClient.fetchCalendars.mockResolvedValueOnce([
        cal("owned", { privilege: [{ read: {} }, { "write-content": {} }] }),
        cal("shared", { privilege: { read: {} } }),
        cal("empty", {}),
        cal("unsaid"),
      ]);
      __mockClient.propfind.mockResolvedValueOnce([
        { props: { currentUserPrivilegeSet: { privilege: [{ read: {} }] } } },
      ]);
      __mockClient.fetchCalendars.mockResolvedValueOnce([]);

      const calendars = await service.listCalendars();

      expect(calendars.map((c) => [c.displayName, c.readOnly])).toEqual([
        ["owned", false],
        ["shared", true],
        ["empty", false],
        ["unsaid", true],
      ]);
      expect(__mockClient.propfind).toHaveBeenCalledTimes(1);
      expect(__mockClient.propfind.mock.calls[0][0].url).toBe("/caldav/unsaid/");
    });

    it("does not send tsdav's supported-report-set requests, and sends the rest as is", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      await service.listCalendars();
      const listingFetch: typeof fetch = __mockClient.fetchCalendars.mock.calls[0][0].fetch;
      const sent = vi.fn().mockResolvedValue(new Response("listing"));
      vi.stubGlobal("fetch", sent);
      try {
        const skipped = await listingFetch("https://dav.example/a/", {
          method: "PROPFIND",
          body: "<d:prop><d:supported-report-set/></d:prop>",
        });
        expect([skipped.ok, await skipped.text()]).toEqual([true, ""]);
        expect(sent).not.toHaveBeenCalled();

        const init = { method: "PROPFIND", body: "<d:prop><d:displayname/></d:prop>" };
        expect(await (await listingFetch("https://dav.example/", init)).text()).toBe("listing");
        expect(sent).toHaveBeenCalledWith("https://dav.example/", init);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("defaults readOnly: false when propfind returns no privilege info", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.propfind.mockResolvedValue([]);

      const calendars = await service.listCalendars();
      expect(calendars[0].readOnly).toBe(false);
    });
  });

  describe("listEvents", () => {
    it("fetches events with time range and returns EventSummary array", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      (parseIcsEvents as any).mockReturnValue([
        {
          uid: "evt-1",
          title: "Team Meeting",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: "Office",
          status: "confirmed",
          recurrenceRule: null,
          isRecurring: false,
        },
      ]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "BEGIN:VCALENDAR...END:VCALENDAR", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);

      const events = await service.listEvents(
        "mailbox/Work",
        "2026-03-10T00:00:00Z",
        "2026-03-10T23:59:59Z",
      );

      expect(events).toHaveLength(1);
      expect(events[0].uid).toBe("evt-1");
      expect(events[0].calendarId).toBe("mailbox/Work");
      expect(events[0].title).toBe("Team Meeting");
      expect(events[0].isRecurring).toBe(false);
      expect(events[0].allDay).toBe(false);
      expect(events[0].location).toBe("Office");
    });

    it("files every event's URL in one go, keeping those before a bad object", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      const cache = await import("../services/urlCache.js");
      const event = (uid: string) => ({
        uid,
        start: "2026-03-10T14:00:00.000Z",
        end: "2026-03-10T15:00:00.000Z",
        allDay: false,
      });
      const objects = [
        { data: "a", url: "/cal/a.ics", etag: '"a"' },
        { data: "b", url: "/cal/b.ics", etag: '"b"' },
      ];
      const list = () =>
        service.listEvents("mailbox/Work", "2026-03-10T00:00:00Z", "2026-03-11T00:00:00Z");
      vi.mocked(cache.setCachedObject).mockClear();
      vi.mocked(cache.setCachedObjects).mockClear();

      // Two occurrences of one series, and another event.
      (parseIcsEvents as any)
        .mockReturnValueOnce([event("a"), event("a")])
        .mockReturnValueOnce([event("b")]);
      __mockClient.fetchCalendarObjects.mockResolvedValue(objects);
      expect(await list()).toHaveLength(3);
      expect(cache.setCachedObject).not.toHaveBeenCalled();
      expect(cache.setCachedObjects).toHaveBeenCalledTimes(1);
      expect(cache.setCachedObjects).toHaveBeenCalledWith(
        "mailbox/Work",
        new Map([
          ["a", { url: "/cal/a.ics", etag: '"a"' }],
          ["b", { url: "/cal/b.ics", etag: '"b"' }],
        ]),
      );

      (parseIcsEvents as any).mockReturnValueOnce([event("a")]).mockImplementationOnce(() => {
        throw new Error("bad object");
      });
      await expect(list()).rejects.toThrow("bad object");
      expect(cache.setCachedObjects).toHaveBeenLastCalledWith(
        "mailbox/Work",
        new Map([["a", { url: "/cal/a.ics", etag: '"a"' }]]),
      );
    });

    it("throws CalendarError for unknown provider", async () => {
      await expect(
        service.listEvents("unknown/cal", "2026-03-10T00:00:00Z", "2026-03-10T23:59:59Z"),
      ).rejects.toThrow("Unknown provider");
    });
  });

  describe("listEventsFull", () => {
    it("returns full events in a single CalDAV fetch (no per-event getEvent)", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      (parseIcsEvents as any).mockReturnValue([
        {
          uid: "evt-1",
          title: "Team Meeting",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: "Office",
          description: "Weekly sync",
          status: "confirmed",
          availability: "busy",
          url: null,
          attendees: [],
          organizer: null,
          recurrenceRule: null,
          isRecurring: false,
          created: null,
          lastModified: null,
          alarms: [],
          categories: [],
          geo: null,
          occurrenceDate: null,
        },
      ]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "BEGIN:VCALENDAR...END:VCALENDAR", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);

      const events = await service.listEventsFull(
        "mailbox/Work",
        "2026-03-10T00:00:00Z",
        "2026-03-10T23:59:59Z",
      );

      expect(__mockClient.fetchCalendarObjects).toHaveBeenCalledTimes(1);
      expect(events).toHaveLength(1);
      expect(events[0].uid).toBe("evt-1");
      expect(events[0].description).toBe("Weekly sync");
      expect(events[0].calendarId).toBe("mailbox/Work");
    });
  });

  describe("getEvent", () => {
    it("fetches a single event by UID and returns full details", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      (parseIcsEvents as any).mockReturnValue([
        {
          uid: "evt-1",
          title: "Team Meeting",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: "Office",
          description: "Weekly standup",
          status: "confirmed",
          availability: "busy",
          url: null,
          attendees: [
            { email: "bob@example.com", name: "Bob", status: null, role: null, type: "unknown" },
          ],
          organizer: { email: "miguel@example.com", name: "Miguel" },
          recurrenceRule: null,
          isRecurring: false,
          created: null,
          lastModified: null,
          alarms: [],
          categories: [],
          geo: null,
        },
      ]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "BEGIN:VCALENDAR...END:VCALENDAR", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);

      const event = await service.getEvent("mailbox/Work", "evt-1");

      expect(event.uid).toBe("evt-1");
      expect(event.calendarId).toBe("mailbox/Work");
      expect(event.title).toBe("Team Meeting");
      expect(event.description).toBe("Weekly standup");
      expect(event.availability).toBe("busy");
      expect(event.attendees).toHaveLength(1);
      expect(event.organizer?.email).toBe("miguel@example.com");
      expect(event.recurrenceRule).toBeNull();
      expect(event.url).toBeNull();
    });

    describe("with occurrenceDate (#39)", () => {
      const SERIES = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//test//EN",
        "BEGIN:VEVENT",
        "UID:standup",
        "DTSTAMP:20260301T000000Z",
        "DTSTART:20260302T150000Z",
        "DTEND:20260302T153000Z",
        "SUMMARY:Standup",
        "LOCATION:Room A",
        "RRULE:FREQ=WEEKLY;BYDAY=MO",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:standup",
        "RECURRENCE-ID:20260309T150000Z",
        "DTSTAMP:20260301T000000Z",
        "DTSTART:20260309T160000Z",
        "DTEND:20260309T163000Z",
        "SUMMARY:Standup (moved to 10am)",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");

      beforeEach(async () => {
        // The real parser: these tests are about which VEVENT is picked.
        const actual = await vi.importActual<typeof import("@miguelarios/pim-core/ics")>(
          "@miguelarios/pim-core/ics",
        );
        const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
        (parseIcsEvents as any).mockImplementation(actual.parseIcsEvents);
        const { __mockClient } = (await import("tsdav")) as any;
        __mockClient.fetchCalendarObjects.mockResolvedValue([
          { data: SERIES, url: "/caldav/work/standup.ics", etag: '"s1"' },
        ]);
      });

      it("returns the override VEVENT for an occurrence that was modified", async () => {
        const event = await service.getEvent("mailbox/Work", "standup", "2026-03-09T15:00:00Z");
        expect(event.title).toBe("Standup (moved to 10am)");
        expect(event.start).toBe("2026-03-09T16:00:00.000Z");
        expect(event.end).toBe("2026-03-09T16:30:00.000Z");
        expect(event.occurrenceDate).toBe("2026-03-09T15:00:00.000Z");
        expect(event.calendarId).toBe("mailbox/Work");
      });

      it("returns a rule-generated occurrence at its own time, with the master's fields", async () => {
        const event = await service.getEvent("mailbox/Work", "standup", "2026-03-16T15:00:00Z");
        expect(event.title).toBe("Standup");
        expect(event.location).toBe("Room A");
        expect(event.start).toBe("2026-03-16T15:00:00.000Z");
        expect(event.end).toBe("2026-03-16T15:30:00.000Z");
        expect(event.occurrenceDate).toBe("2026-03-16T15:00:00.000Z");
      });

      it("still returns the master when occurrenceDate is omitted", async () => {
        const event = await service.getEvent("mailbox/Work", "standup");
        expect(event.title).toBe("Standup");
        expect(event.start).toBe("2026-03-02T15:00:00.000Z");
        expect(event.isRecurring).toBe(true);
        expect(event.occurrenceDate).toBeNull();
      });

      it("reports not-found for a date the rule never generates", async () => {
        await expect(
          service.getEvent("mailbox/Work", "standup", "2026-03-11T15:00:00Z"),
        ).rejects.toMatchObject({ code: "EVENT_NOT_FOUND" });
      });

      it("rejects occurrenceDate on a non-recurring event", async () => {
        const { __mockClient } = (await import("tsdav")) as any;
        __mockClient.fetchCalendarObjects.mockResolvedValue([
          {
            data: SERIES.replace("RRULE:FREQ=WEEKLY;BYDAY=MO\r\n", ""),
            url: "/caldav/work/standup.ics",
            etag: '"s2"',
          },
        ]);
        await expect(
          service.getEvent("mailbox/Work", "standup", "2026-03-09T15:00:00Z"),
        ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      });

      it("rejects an unparseable occurrenceDate", async () => {
        await expect(
          service.getEvent("mailbox/Work", "standup", "next monday"),
        ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      });
    });

    it("throws CalendarError when event not found", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      (parseIcsEvents as any).mockReturnValue([{ uid: "other-event", summary: "Other" }]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "...", url: "/cal/other.ics", etag: '"e1"' },
      ]);

      await expect(service.getEvent("mailbox/Work", "evt-missing")).rejects.toThrow("not found");
    });

    it("tries the canonical URL (<cal>/<uid>.ics) first — single targeted fetch", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      (parseIcsEvents as any).mockReturnValue([
        {
          uid: "evt-1",
          title: "Team Meeting",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: null,
          description: null,
          status: "confirmed",
          availability: "busy",
          url: null,
          attendees: [],
          organizer: null,
          recurrenceRule: null,
          isRecurring: false,
          created: null,
          lastModified: null,
          alarms: [],
          categories: [],
          geo: null,
        },
      ]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "ICS evt-1 blob", url: "/caldav/work/evt-1.ics", etag: '"e1"' },
      ]);

      await service.getEvent("mailbox/Work", "evt-1");

      // Exactly one fetchCalendarObjects call — targeted multiget via objectUrls.
      // No filter, no scan, no cache lookup necessary.
      expect(__mockClient.fetchCalendarObjects).toHaveBeenCalledTimes(1);
      const args = __mockClient.fetchCalendarObjects.mock.calls[0][0];
      expect(args.objectUrls).toEqual(["/caldav/work/evt-1.ics"]);
      expect(args.filters).toBeUndefined();
    });

    it("falls back to UID prop-filter then full scan when canonical URL misses", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      (parseIcsEvents as any).mockReturnValue([
        {
          uid: "evt-1",
          title: "Team Meeting",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: null,
          description: null,
          status: "confirmed",
          availability: "busy",
          url: null,
          attendees: [],
          organizer: null,
          recurrenceRule: null,
          isRecurring: false,
          created: null,
          lastModified: null,
          alarms: [],
          categories: [],
          geo: null,
        },
      ]);
      // Call sequence when the canonical URL misses, cache is empty, filter
      // returns nothing, and the full scan is the only path that finds it.
      __mockClient.fetchCalendarObjects
        // 1) canonical URL probe: miss
        .mockResolvedValueOnce([])
        // 2) UID filter: server ignored / no match
        .mockResolvedValueOnce([])
        // 3) full scan: returns the event with a substring-matching ICS
        .mockResolvedValueOnce([
          { data: "BEGIN:VEVENT\nUID:evt-1\nEND:VEVENT", url: "/cal/other-path.ics", etag: '"e1"' },
        ]);

      const event = await service.getEvent("mailbox/Work", "evt-1");
      expect(event.uid).toBe("evt-1");
      expect(__mockClient.fetchCalendarObjects).toHaveBeenCalledTimes(3);
      // Third call must be unfiltered (full scan)
      const scanCallArgs = __mockClient.fetchCalendarObjects.mock.calls[2][0];
      expect(scanCallArgs.filters).toBeUndefined();
      expect(scanCallArgs.objectUrls).toBeUndefined();
    });

    it("sends a UID prop-filter as the second fallback (when canonical URL misses)", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      (parseIcsEvents as any).mockReturnValue([
        {
          uid: "evt-1",
          title: "Team Meeting",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: null,
          description: null,
          status: "confirmed",
          availability: "busy",
          url: null,
          attendees: [],
          organizer: null,
          recurrenceRule: null,
          isRecurring: false,
          created: null,
          lastModified: null,
          alarms: [],
          categories: [],
          geo: null,
        },
      ]);
      __mockClient.fetchCalendarObjects
        .mockResolvedValueOnce([]) // canonical URL: miss
        .mockResolvedValueOnce([{ data: "...", url: "/cal/xyz.ics", etag: '"e1"' }]); // filter: hit

      await service.getEvent("mailbox/Work", "evt-1");

      const filterCallArgs = __mockClient.fetchCalendarObjects.mock.calls[1][0];
      expect(filterCallArgs.filters).toBeDefined();
      const propFilter = filterCallArgs.filters["comp-filter"]["comp-filter"]["prop-filter"];
      expect(propFilter._attributes.name).toBe("UID");
      expect(propFilter["text-match"]._text).toBe("evt-1");
    });

    it("uses the cached URL fast path when a UID→URL mapping exists", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      const { setCachedObject } = (await import("../services/urlCache.js")) as any;

      // Seed the cache with a non-canonical URL so the canonical-URL fast
      // path is guaranteed to miss first, forcing the cache path to be used.
      setCachedObject("mailbox/Work", "evt-1", {
        url: "/cal/non-canonical-path.ics",
        etag: '"e1"',
      });

      (parseIcsEvents as any).mockReturnValue([
        {
          uid: "evt-1",
          title: "Team Meeting",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: null,
          description: null,
          status: "confirmed",
          availability: "busy",
          url: null,
          attendees: [],
          organizer: null,
          recurrenceRule: null,
          isRecurring: false,
          created: null,
          lastModified: null,
          alarms: [],
          categories: [],
          geo: null,
        },
      ]);
      __mockClient.fetchCalendarObjects
        // 1) canonical URL (/caldav/work/evt-1.ics) misses — this UID's file
        //    wasn't stored under the conventional filename
        .mockResolvedValueOnce([])
        // 2) cached URL (/cal/non-canonical-path.ics) hits
        .mockResolvedValueOnce([
          { data: "ICS evt-1 blob", url: "/cal/non-canonical-path.ics", etag: '"e1"' },
        ]);

      const event = await service.getEvent("mailbox/Work", "evt-1");
      expect(event.uid).toBe("evt-1");
      // Exactly 2 calls: canonical URL probe (miss) then cached URL (hit)
      expect(__mockClient.fetchCalendarObjects).toHaveBeenCalledTimes(2);
      const cachedCallArgs = __mockClient.fetchCalendarObjects.mock.calls[1][0];
      expect(cachedCallArgs.objectUrls).toEqual(["/cal/non-canonical-path.ics"]);
      expect(cachedCallArgs.filters).toBeUndefined();
    });

    it("drops a stale URL-cache entry and falls through when the targeted fetch misses", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      const { setCachedObject, getCachedObject } = (await import("../services/urlCache.js")) as any;

      setCachedObject("mailbox/Work", "evt-1", { url: "/cal/old-url.ics", etag: '"e0"' });

      // parseIcsEvents: first call returns no match (cache stale), later calls return the real event
      (parseIcsEvents as any).mockImplementation((data: string) => {
        if (data === "stale") return [{ uid: "other-event" }];
        return [
          {
            uid: "evt-1",
            title: "Team Meeting",
            start: "2026-03-10T14:00:00.000Z",
            end: "2026-03-10T15:00:00.000Z",
            allDay: false,
            location: null,
            description: null,
            status: "confirmed",
            availability: "busy",
            url: null,
            attendees: [],
            organizer: null,
            recurrenceRule: null,
            isRecurring: false,
            created: null,
            lastModified: null,
            alarms: [],
            categories: [],
            geo: null,
          },
        ];
      });
      __mockClient.fetchCalendarObjects
        // 1) canonical URL probe: miss
        .mockResolvedValueOnce([])
        // 2) cached URL fetch: returns a different event's ICS (cache stale)
        .mockResolvedValueOnce([{ data: "stale", url: "/cal/old-url.ics", etag: '"e0"' }])
        // 3) UID filter path finds the real event
        .mockResolvedValueOnce([{ data: "real evt-1", url: "/cal/evt-1.ics", etag: '"e1"' }]);

      const event = await service.getEvent("mailbox/Work", "evt-1");
      expect(event.uid).toBe("evt-1");
      // Stale entry was dropped and replaced with the fresh one
      expect(getCachedObject("mailbox/Work", "evt-1")).toEqual({
        url: "/cal/evt-1.ics",
        etag: '"e1"',
      });
    });

    it("getEvent returns new fields (alarms, categories, geo, attendee type)", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      (parseIcsEvents as any).mockReturnValue([
        {
          uid: "evt-full",
          title: "Full Event",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: "Office",
          description: "Test",
          status: "confirmed",
          availability: "busy",
          url: null,
          attendees: [
            {
              email: "alice@example.com",
              name: "Alice",
              status: "accepted",
              role: "req-participant",
              type: "person",
            },
            { email: "rooma@example.com", name: "Room A", status: null, role: null, type: "room" },
          ],
          organizer: { email: "miguel@example.com", name: "Miguel" },
          recurrenceRule: null,
          isRecurring: false,
          created: null,
          lastModified: null,
          alarms: [{ type: "relative", trigger: -900, triggerHuman: "15 minutes before" }],
          categories: ["Meeting", "Project-X"],
          geo: { latitude: 37.386, longitude: -122.083 },
        },
      ]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "...", url: "/cal/evt-full.ics", etag: '"e1"' },
      ]);

      const event = await service.getEvent("mailbox/Work", "evt-full");

      expect(event.alarms).toHaveLength(1);
      expect(event.alarms[0].trigger).toBe(-900);
      expect(event.categories).toEqual(["Meeting", "Project-X"]);
      expect(event.geo).toEqual({ latitude: 37.386, longitude: -122.083 });
      expect(event.attendees[0].type).toBe("person");
      expect(event.attendees[1].type).toBe("room");
    });
  });

  describe("getEvents", () => {
    const objectOf = (uid: string) => ({
      data: uid,
      url: `/caldav/work/${uid}.ics`,
      etag: `"${uid}"`,
    });
    const uidOf = (url: string) => url.replace(/^.*\/(.*)\.ics$/, "$1");

    beforeEach(async () => {
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      (parseIcsEvents as any).mockImplementation((uid: string) => [
        { uid, title: "master" },
        { uid, title: "override" },
      ]);
    });

    it("reads every event with one request and caches each location", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { getCachedObject } = await import("../services/urlCache.js");
      __mockClient.fetchCalendarObjects.mockImplementation(async (p: any) =>
        p.objectUrls.map((url: string) => objectOf(uidOf(url))).reverse(),
      );

      const events = await service.getEvents("mailbox/Work", ["m1", "m2", "m3"]);

      expect([...events.keys()].sort()).toEqual(["m1", "m2", "m3"]);
      expect(events.get("m2")).toMatchObject({ uid: "m2", title: "master" });
      expect(__mockClient.fetchCalendarObjects).toHaveBeenCalledTimes(1);
      expect(getCachedObject("mailbox/Work", "m2")).toEqual({
        url: "/caldav/work/m2.ics",
        etag: '"m2"',
      });
    });

    it("splits a long list into requests of 50", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchCalendarObjects.mockImplementation(async (p: any) =>
        p.objectUrls.map((url: string) => objectOf(uidOf(url))),
      );
      const uids = Array.from({ length: 120 }, (_, i) => `n${i}`);
      const events = await service.getEvents("mailbox/Work", uids);
      expect(events.size).toBe(120);
      expect(
        __mockClient.fetchCalendarObjects.mock.calls.map(([p]: any) => p.objectUrls.length),
      ).toEqual([50, 50, 20]);
    });

    it("reads one by one when the batch fails, and leaves out what cannot be read", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      // What tsdav does when one of the URLs is missing: the whole answer is rejected.
      __mockClient.fetchCalendarObjects.mockImplementation(async (p: any) => {
        const asked: string[] = p.objectUrls ?? [];
        if (asked.some((url) => uidOf(url) === "gone")) throw new Error("404");
        return asked.map((url) => objectOf(uidOf(url)));
      });
      const events = await service.getEvents("mailbox/Work", ["k1", "gone", "k2"]);
      expect([...events.keys()]).toEqual(["k1", "k2"]);
    });
  });

  describe("createEvent", () => {
    it("creates a calendar object and returns event built from ICS", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      __mockClient.createCalendarObject.mockResolvedValue({ ok: true });

      // parseIcsEvents called to build EventFull from ICS (no re-fetch)
      (parseIcsEvents as any).mockReturnValue([
        {
          uid: "new-evt",
          title: "New Event",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: null,
          description: null,
          status: null,
          availability: null,
          url: null,
          attendees: [],
          organizer: null,
          recurrenceRule: null,
          isRecurring: false,
          created: null,
          lastModified: null,
          alarms: [],
          categories: [],
          geo: null,
        },
      ]);

      const result = await service.createEvent(
        "mailbox/Work",
        "BEGIN:VCALENDAR\nEND:VCALENDAR",
        "new-evt",
      );

      expect(result.uid).toBe("new-evt");
      expect(result.title).toBe("New Event");
      expect(result.calendarId).toBe("mailbox/Work");
      expect(__mockClient.createCalendarObject).toHaveBeenCalled();
      // Should NOT call fetchCalendarObjects (no post-write re-fetch)
      expect(__mockClient.fetchCalendarObjects).not.toHaveBeenCalled();
    });

    it("throws CalendarError when server returns non-ok response", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.createCalendarObject.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
      });

      await expect(
        service.createEvent("mailbox/Work", "BEGIN:VCALENDAR\nEND:VCALENDAR", "new-evt"),
      ).rejects.toThrow("Failed to create event: 500 Internal Server Error");
    });
  });

  describe("updateEvent", () => {
    it("updates an existing calendar object and returns the updated event", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      // findCalendarObject call: parseIcsEvents matches uid to find the object
      (parseIcsEvents as any).mockReturnValueOnce([{ uid: "evt-1" }]);
      __mockClient.fetchCalendarObjects.mockResolvedValueOnce([
        { data: "...", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);

      __mockClient.updateCalendarObject.mockResolvedValue({ ok: true });

      // After write: parseIcsEvents called on the ICS string to build EventFull
      const fullEvent = {
        uid: "evt-1",
        title: "Updated Meeting",
        start: "2026-03-10T14:00:00.000Z",
        end: "2026-03-10T15:00:00.000Z",
        allDay: false,
        location: null,
        description: null,
        status: null,
        availability: null,
        url: null,
        attendees: [],
        organizer: null,
        recurrenceRule: null,
        isRecurring: false,
        created: null,
        lastModified: null,
        alarms: [],
        categories: [],
        geo: null,
      };
      (parseIcsEvents as any).mockReturnValueOnce([fullEvent]);

      const result = await service.updateEvent(
        "mailbox/Work",
        "evt-1",
        "BEGIN:VCALENDAR\nUPDATED\nEND:VCALENDAR",
      );

      expect(result.uid).toBe("evt-1");
      expect(result.title).toBe("Updated Meeting");
      expect(__mockClient.updateCalendarObject).toHaveBeenCalled();
    });

    it("throws CalendarError when event to update is not found", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      (parseIcsEvents as any).mockReturnValue([]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([]);

      await expect(service.updateEvent("mailbox/Work", "missing", "...")).rejects.toThrow(
        "not found",
      );
    });

    it("throws CalendarError when retried PUT still returns 412", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      // findCalendarObject succeeds on both the initial lookup and the post-412 refetch
      (parseIcsEvents as any).mockReturnValue([{ uid: "evt-1" }]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "...", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);

      __mockClient.updateCalendarObject.mockResolvedValue({
        ok: false,
        status: 412,
        statusText: "Precondition Failed",
      });

      await expect(
        service.updateEvent("mailbox/Work", "evt-1", "BEGIN:VCALENDAR\nEND:VCALENDAR"),
      ).rejects.toThrow("Failed to update event: 412 Precondition Failed");
      // Initial PUT + one retry
      expect(__mockClient.updateCalendarObject).toHaveBeenCalledTimes(2);
    });

    it("throws CalendarError when server returns non-412 non-ok response", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      (parseIcsEvents as any).mockReturnValueOnce([{ uid: "evt-1" }]);
      __mockClient.fetchCalendarObjects.mockResolvedValueOnce([
        { data: "...", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);

      __mockClient.updateCalendarObject.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
      });

      await expect(
        service.updateEvent("mailbox/Work", "evt-1", "BEGIN:VCALENDAR\nEND:VCALENDAR"),
      ).rejects.toThrow("Failed to update event: 500 Internal Server Error");
      // No retry for non-412 errors
      expect(__mockClient.updateCalendarObject).toHaveBeenCalledTimes(1);
    });

    it("retries once with a fresh etag on 412 and succeeds", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      const fullEvent = {
        uid: "evt-1",
        title: "Updated Meeting",
        start: "2026-03-10T14:00:00.000Z",
        end: "2026-03-10T15:00:00.000Z",
        allDay: false,
        location: null,
        description: null,
        status: null,
        availability: null,
        url: null,
        attendees: [],
        organizer: null,
        recurrenceRule: null,
        isRecurring: false,
        created: null,
        lastModified: null,
        alarms: [],
        categories: [],
        geo: null,
      };

      // Two findCalendarObject calls (initial + retry), each parses one event; final
      // parse builds the EventFull response.
      (parseIcsEvents as any)
        .mockReturnValueOnce([{ uid: "evt-1" }])
        .mockReturnValueOnce([{ uid: "evt-1" }])
        .mockReturnValueOnce([fullEvent]);

      __mockClient.fetchCalendarObjects
        .mockResolvedValueOnce([{ data: "...", url: "/cal/evt-1.ics", etag: '"stale"' }])
        .mockResolvedValueOnce([{ data: "...", url: "/cal/evt-1.ics", etag: '"fresh"' }]);

      __mockClient.updateCalendarObject
        .mockResolvedValueOnce({ ok: false, status: 412, statusText: "Precondition Failed" })
        .mockResolvedValueOnce({ ok: true });

      const result = await service.updateEvent(
        "mailbox/Work",
        "evt-1",
        "BEGIN:VCALENDAR\nUPDATED\nEND:VCALENDAR",
      );

      expect(result.uid).toBe("evt-1");
      expect(__mockClient.updateCalendarObject).toHaveBeenCalledTimes(2);
      // First PUT used the stale etag, retry used the fresh one
      expect(__mockClient.updateCalendarObject).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          calendarObject: expect.objectContaining({ etag: '"stale"' }),
        }),
      );
      expect(__mockClient.updateCalendarObject).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          calendarObject: expect.objectContaining({ etag: '"fresh"' }),
        }),
      );
    });

    it("retries with a fresh etag on 412 even when meta was provided by the caller", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      const fullEvent = {
        uid: "evt-1",
        title: "Updated Meeting",
        start: "2026-03-10T14:00:00.000Z",
        end: "2026-03-10T15:00:00.000Z",
        allDay: false,
        location: null,
        description: null,
        status: null,
        availability: null,
        url: null,
        attendees: [],
        organizer: null,
        recurrenceRule: null,
        isRecurring: false,
        created: null,
        lastModified: null,
        alarms: [],
        categories: [],
        geo: null,
      };

      // parseIcsEvents: one call inside the refetch's findCalendarObject, one for the final response.
      (parseIcsEvents as any)
        .mockReturnValueOnce([{ uid: "evt-1" }])
        .mockReturnValueOnce([fullEvent]);

      __mockClient.fetchCalendarObjects.mockResolvedValueOnce([
        { data: "...", url: "/cal/evt-1.ics", etag: '"fresh"' },
      ]);

      __mockClient.updateCalendarObject
        .mockResolvedValueOnce({ ok: false, status: 412, statusText: "Precondition Failed" })
        .mockResolvedValueOnce({ ok: true });

      const result = await service.updateEvent(
        "mailbox/Work",
        "evt-1",
        "BEGIN:VCALENDAR\nUPDATED\nEND:VCALENDAR",
        { url: "/cal/evt-1.ics", etag: '"stale"' },
      );

      expect(result.uid).toBe("evt-1");
      expect(__mockClient.updateCalendarObject).toHaveBeenCalledTimes(2);
      // First PUT used the caller-supplied stale etag
      expect(__mockClient.updateCalendarObject).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          calendarObject: expect.objectContaining({ etag: '"stale"' }),
        }),
      );
      // Retry used the fresh etag from the server
      expect(__mockClient.updateCalendarObject).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          calendarObject: expect.objectContaining({ etag: '"fresh"' }),
        }),
      );
      // Refetch happened exactly once (for the retry)
      expect(__mockClient.fetchCalendarObjects).toHaveBeenCalledTimes(1);
    });

    it("skips findCalendarObject when meta is provided", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      const fullEvent = {
        uid: "evt-1",
        title: "Updated Meeting",
        start: "2026-03-10T14:00:00.000Z",
        end: "2026-03-10T15:00:00.000Z",
        allDay: false,
        location: null,
        description: null,
        status: null,
        availability: null,
        url: null,
        attendees: [],
        organizer: null,
        recurrenceRule: null,
        isRecurring: false,
        created: null,
        lastModified: null,
        alarms: [],
        categories: [],
        geo: null,
      };

      __mockClient.updateCalendarObject.mockResolvedValue({ ok: true });
      // parseIcsEvents called only for building EventFull from ICS (no findCalendarObject)
      (parseIcsEvents as any).mockReturnValue([fullEvent]);

      const result = await service.updateEvent(
        "mailbox/Work",
        "evt-1",
        "BEGIN:VCALENDAR\nUPDATED\nEND:VCALENDAR",
        { url: "/cal/evt-1.ics", etag: '"e1"' },
      );

      expect(result.uid).toBe("evt-1");
      expect(result.title).toBe("Updated Meeting");
      // fetchCalendarObjects should NOT have been called (meta provided)
      expect(__mockClient.fetchCalendarObjects).not.toHaveBeenCalled();
      expect(__mockClient.updateCalendarObject).toHaveBeenCalledWith(
        expect.objectContaining({
          calendarObject: expect.objectContaining({
            url: "/cal/evt-1.ics",
            etag: '"e1"',
          }),
        }),
      );
    });
  });

  describe("moveEvent", () => {
    it("moves a calendar object to another calendar in the same provider", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      (parseIcsEvents as any)
        .mockReturnValueOnce([{ uid: "evt-1" }])
        .mockReturnValueOnce([{ uid: "evt-1" }])
        .mockReturnValueOnce([
          {
            uid: "evt-1",
            title: "Moved Meeting",
            start: "2026-03-10T14:00:00.000Z",
            end: "2026-03-10T15:00:00.000Z",
            allDay: false,
            location: null,
            description: null,
            status: null,
            availability: null,
            url: null,
            attendees: [],
            organizer: null,
            recurrenceRule: null,
            isRecurring: false,
            created: null,
            lastModified: null,
            alarms: [],
            categories: [],
            geo: null,
          },
        ]);

      __mockClient.fetchCalendarObjects
        .mockResolvedValueOnce([
          { data: "...", url: "https://dav.example.com/cal/work/evt-1.ics", etag: '"e1"' },
        ])
        .mockResolvedValueOnce([
          { data: "...", url: "https://dav.example.com/cal/personal/evt-1.ics", etag: '"e2"' },
        ]);

      const fetchMock = vi
        .fn()
        .mockResolvedValue({ ok: true, status: 201, statusText: "Created" } as Response);
      vi.stubGlobal("fetch", fetchMock);

      const result = await service.moveEvent("mailbox/Work", "evt-1", "mailbox/Personal");

      expect(result.uid).toBe("evt-1");
      expect(fetchMock).toHaveBeenCalledWith(
        "https://dav.example.com/cal/work/evt-1.ics",
        expect.objectContaining({
          method: "MOVE",
          headers: expect.objectContaining({
            Destination: "https://dav.mailbox.org/caldav/personal/evt-1.ics",
            Overwrite: "F",
            "If-Match": '"e1"',
          }),
        }),
      );
      vi.unstubAllGlobals();
    });

    it("rejects moves across providers/accounts", async () => {
      await expect(service.moveEvent("mailbox/Work", "evt-1", "nextcloud/Work")).rejects.toThrow(
        "Moving events across providers/accounts is not supported",
      );
    });

    it("retries once with a fresh etag on 412 and succeeds", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      (parseIcsEvents as any)
        .mockReturnValueOnce([{ uid: "evt-1" }])
        .mockReturnValueOnce([{ uid: "evt-1" }])
        .mockReturnValueOnce([{ uid: "evt-1" }])
        .mockReturnValueOnce([
          {
            uid: "evt-1",
            title: "Moved Meeting",
            start: "2026-03-10T14:00:00.000Z",
            end: "2026-03-10T15:00:00.000Z",
            allDay: false,
            location: null,
            description: null,
            status: null,
            availability: null,
            url: null,
            attendees: [],
            organizer: null,
            recurrenceRule: null,
            isRecurring: false,
            created: null,
            lastModified: null,
            alarms: [],
            categories: [],
            geo: null,
          },
        ]);

      __mockClient.fetchCalendarObjects
        .mockResolvedValueOnce([
          { data: "...", url: "https://dav.example.com/cal/work/evt-1.ics", etag: '"stale"' },
        ])
        .mockResolvedValueOnce([
          { data: "...", url: "https://dav.example.com/cal/work/evt-1.ics", etag: '"fresh"' },
        ])
        .mockResolvedValueOnce([
          { data: "...", url: "https://dav.example.com/cal/personal/evt-1.ics", etag: '"e2"' },
        ]);

      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 412,
          statusText: "Precondition Failed",
        } as Response)
        .mockResolvedValueOnce({ ok: true, status: 201, statusText: "Created" } as Response);
      vi.stubGlobal("fetch", fetchMock);

      const result = await service.moveEvent("mailbox/Work", "evt-1", "mailbox/Personal");

      expect(result.uid).toBe("evt-1");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        "https://dav.example.com/cal/work/evt-1.ics",
        expect.objectContaining({
          headers: expect.objectContaining({ "If-Match": '"stale"' }),
        }),
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        "https://dav.example.com/cal/work/evt-1.ics",
        expect.objectContaining({
          headers: expect.objectContaining({ "If-Match": '"fresh"' }),
        }),
      );
      vi.unstubAllGlobals();
    });

    it("throws CalendarError when MOVE fails", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      (parseIcsEvents as any).mockReturnValue([{ uid: "evt-1" }]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "...", url: "https://dav.example.com/cal/work/evt-1.ics", etag: '"e1"' },
      ]);

      const fetchMock = vi
        .fn()
        .mockResolvedValue({ ok: false, status: 409, statusText: "Conflict" } as Response);
      vi.stubGlobal("fetch", fetchMock);

      await expect(service.moveEvent("mailbox/Work", "evt-1", "mailbox/Personal")).rejects.toThrow(
        "Failed to move event: 409 Conflict",
      );
      vi.unstubAllGlobals();
    });
  });

  describe("deleteEvent", () => {
    it("deletes a calendar object by UID", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      (parseIcsEvents as any).mockReturnValue([{ uid: "evt-1" }]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "...", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);

      await service.deleteEvent("mailbox/Work", "evt-1");

      expect(__mockClient.deleteCalendarObject).toHaveBeenCalledWith(
        expect.objectContaining({
          calendarObject: expect.objectContaining({
            url: "/cal/evt-1.ics",
            etag: '"e1"',
          }),
        }),
      );
    });

    it("throws CalendarError when server returns non-ok response", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      (parseIcsEvents as any).mockReturnValue([{ uid: "evt-1" }]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "...", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);

      __mockClient.deleteCalendarObject.mockResolvedValue({
        ok: false,
        status: 404,
        statusText: "Not Found",
      });

      await expect(service.deleteEvent("mailbox/Work", "evt-1")).rejects.toThrow(
        "Failed to delete event: 404 Not Found",
      );
    });

    it("skips findCalendarObject when meta is provided", async () => {
      const { __mockClient } = (await import("tsdav")) as any;

      __mockClient.deleteCalendarObject.mockResolvedValue({ ok: true });

      await service.deleteEvent("mailbox/Work", "evt-1", { url: "/cal/evt-1.ics", etag: '"e1"' });

      // fetchCalendarObjects should NOT have been called (meta provided)
      expect(__mockClient.fetchCalendarObjects).not.toHaveBeenCalled();
      expect(__mockClient.deleteCalendarObject).toHaveBeenCalledWith(
        expect.objectContaining({
          calendarObject: expect.objectContaining({
            url: "/cal/evt-1.ics",
            etag: '"e1"',
          }),
        }),
      );
    });

    it("retries once with a fresh etag on 412 and succeeds", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      // Two findCalendarObject calls: initial lookup + retry refetch
      (parseIcsEvents as any).mockReturnValue([{ uid: "evt-1" }]);
      __mockClient.fetchCalendarObjects
        .mockResolvedValueOnce([{ data: "...", url: "/cal/evt-1.ics", etag: '"stale"' }])
        .mockResolvedValueOnce([{ data: "...", url: "/cal/evt-1.ics", etag: '"fresh"' }]);

      __mockClient.deleteCalendarObject
        .mockResolvedValueOnce({ ok: false, status: 412, statusText: "Precondition Failed" })
        .mockResolvedValueOnce({ ok: true });

      await service.deleteEvent("mailbox/Work", "evt-1");

      expect(__mockClient.deleteCalendarObject).toHaveBeenCalledTimes(2);
      expect(__mockClient.deleteCalendarObject).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          calendarObject: expect.objectContaining({ etag: '"stale"' }),
        }),
      );
      expect(__mockClient.deleteCalendarObject).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          calendarObject: expect.objectContaining({ etag: '"fresh"' }),
        }),
      );
    });

    it("throws CalendarError when retried DELETE still returns 412", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      (parseIcsEvents as any).mockReturnValue([{ uid: "evt-1" }]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "...", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);

      __mockClient.deleteCalendarObject.mockResolvedValue({
        ok: false,
        status: 412,
        statusText: "Precondition Failed",
      });

      await expect(service.deleteEvent("mailbox/Work", "evt-1")).rejects.toThrow(
        "Failed to delete event: 412 Precondition Failed",
      );
      // Initial DELETE + one retry
      expect(__mockClient.deleteCalendarObject).toHaveBeenCalledTimes(2);
    });
  });

  describe("getFreeBusy (#48)", () => {
    const VFREEBUSY = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//server//EN",
      "BEGIN:VFREEBUSY",
      "DTSTART:20260310T080000Z",
      "DTEND:20260310T170000Z",
      "FREEBUSY:20260310T090000Z/20260310T100000Z",
      "FREEBUSY;FBTYPE=BUSY-TENTATIVE:20260310T140000Z/20260310T150000Z",
      "END:VFREEBUSY",
      "END:VCALENDAR",
    ].join("\r\n");

    const serverReply = (ok = true) =>
      vi.fn().mockResolvedValue({
        ok,
        status: ok ? 200 : 403,
        headers: new Headers({ "content-type": ok ? "text/calendar; charset=utf-8" : "text/html" }),
        text: async () => (ok ? VFREEBUSY : "<html>Forbidden</html>"),
      });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("asks the server with a free-busy-query REPORT and returns its typed periods", async () => {
      const fetchMock = serverReply();
      vi.stubGlobal("fetch", fetchMock);

      const result = await service.getFreeBusy(
        ["mailbox/Work"],
        "2026-03-10T08:00:00Z",
        "2026-03-10T17:00:00Z",
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("https://dav.mailbox.org/caldav/work/");
      expect(init.method).toBe("REPORT");
      expect(init.headers.Depth).toBe("0");
      expect(init.headers.Authorization).toMatch(/^Basic /);
      expect(init.body).toContain("<C:free-busy-query");
      expect(init.body).toContain('start="20260310T080000Z" end="20260310T170000Z"');
      expect(result.sources).toEqual({ "mailbox/Work": "server" });
      expect(result.busy).toEqual([
        { start: "2026-03-10T09:00:00.000Z", end: "2026-03-10T10:00:00.000Z", type: "busy" },
        { start: "2026-03-10T14:00:00.000Z", end: "2026-03-10T15:00:00.000Z", type: "tentative" },
      ]);
      const { __mockClient } = (await import("tsdav")) as any;
      expect(__mockClient.fetchCalendarObjects).not.toHaveBeenCalled();
    });

    it("drops tentative periods from a server answer when asked to", async () => {
      vi.stubGlobal("fetch", serverReply());
      const result = await service.getFreeBusy(
        ["mailbox/Work"],
        "2026-03-10T08:00:00Z",
        "2026-03-10T17:00:00Z",
        { ignoreTentative: true },
      );
      expect(result.busy.map((p) => p.type)).toEqual(["busy"]);
    });

    it("computes from the events when the server declines the report", async () => {
      vi.stubGlobal("fetch", serverReply(false));
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "ics-0", url: "/cal/evt-0.ics", etag: '"e0"' },
      ]);
      parseIcsEvents.mockReturnValueOnce([
        {
          uid: "a",
          start: "2026-03-10T09:00:00.000Z",
          end: "2026-03-10T10:00:00.000Z",
          allDay: false,
          status: "confirmed",
          availability: "busy",
        },
        {
          uid: "b",
          start: "2026-03-10T09:30:00.000Z",
          end: "2026-03-10T11:00:00.000Z",
          allDay: false,
          status: "tentative",
          availability: "busy",
        },
        {
          uid: "c",
          start: "2026-03-10T12:00:00.000Z",
          end: "2026-03-10T13:00:00.000Z",
          allDay: false,
          status: "confirmed",
          availability: "free",
        },
        {
          uid: "d",
          start: "2026-03-10T00:00:00.000Z",
          end: "2026-03-11T00:00:00.000Z",
          allDay: true,
          status: "confirmed",
          availability: "busy",
        },
      ]);

      const result = await service.getFreeBusy(
        ["mailbox/Work"],
        "2026-03-10T08:00:00Z",
        "2026-03-10T17:00:00Z",
      );

      expect(result.sources).toEqual({ "mailbox/Work": "computed" });
      // Free and all-day events do not block; tentative keeps its own type.
      expect(result.busy).toEqual([
        { start: "2026-03-10T09:00:00.000Z", end: "2026-03-10T10:00:00.000Z", type: "busy" },
        { start: "2026-03-10T09:30:00.000Z", end: "2026-03-10T11:00:00.000Z", type: "tentative" },
      ]);
    });

    it("clips an all-day event to the range when it counts as busy", async () => {
      vi.stubGlobal("fetch", serverReply(false));
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "ics-0", url: "/cal/evt-0.ics", etag: '"e0"' },
      ]);
      parseIcsEvents.mockReturnValueOnce([
        {
          uid: "d",
          start: "2026-03-10T00:00:00.000Z",
          end: "2026-03-11T00:00:00.000Z",
          allDay: true,
          status: "confirmed",
          availability: "busy",
        },
      ]);
      const result = await service.getFreeBusy(
        ["mailbox/Work"],
        "2026-03-10T08:00:00Z",
        "2026-03-10T17:00:00Z",
        { includeAllDayAsBusy: true },
      );
      expect(result.busy).toEqual([
        { start: "2026-03-10T08:00:00.000Z", end: "2026-03-10T17:00:00.000Z", type: "busy" },
      ]);
    });

    it("reports the source per calendar when they differ", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "text/calendar" }),
          text: async () => VFREEBUSY,
        })
        .mockRejectedValueOnce(new Error("ECONNRESET"));
      vi.stubGlobal("fetch", fetchMock);
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchCalendarObjects.mockResolvedValue([]);

      const result = await service.getFreeBusy(
        ["mailbox/Work", "mailbox/Personal"],
        "2026-03-10T08:00:00Z",
        "2026-03-10T17:00:00Z",
      );
      expect(result.sources).toEqual({ "mailbox/Work": "server", "mailbox/Personal": "computed" });
    });

    it("throws CalendarError for an unknown calendar", async () => {
      vi.stubGlobal("fetch", serverReply());
      await expect(
        service.getFreeBusy(["mailbox/Nope"], "2026-03-10T08:00:00Z", "2026-03-10T17:00:00Z"),
      ).rejects.toMatchObject({ code: "CALENDAR_NOT_FOUND" });
    });
  });

  describe("reading several calendars at once", () => {
    const RANGE = ["2026-03-10T08:00:00Z", "2026-03-10T17:00:00Z"] as const;
    const names = Array.from({ length: 20 }, (_, i) => `Cal${i}`);
    const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    beforeEach(async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      // Two providers, so each listing is asked for once per account.
      for (let i = 0; i < 2; i++) {
        __mockClient.fetchCalendars.mockResolvedValueOnce(
          names.map((name) => ({ displayName: name, url: `https://dav.example/${name}/` })),
        );
      }
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no free-busy-query")));
    });

    afterEach(async () => {
      vi.unstubAllGlobals();
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchCalendars.mockReset().mockResolvedValue([
        { displayName: "Work", url: "/caldav/work/", ctag: "ctag-1", components: ["VEVENT"] },
        {
          displayName: "Personal",
          url: "/caldav/personal/",
          ctag: "ctag-2",
          components: ["VEVENT"],
        },
      ]);
      __mockClient.fetchCalendarObjects.mockReset().mockResolvedValue([]);
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;
      parseIcsEvents.mockReset().mockReturnValue([]);
    });

    it("reads 3 calendars at a time, over one login and one listing per account", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      let running = 0;
      let peak = 0;
      __mockClient.fetchCalendarObjects.mockImplementation(async () => {
        peak = Math.max(peak, ++running);
        await later(2);
        running--;
        return [];
      });
      await service.getFreeBusy(
        names.flatMap((name) => [`mailbox/${name}`, `nextcloud/${name}`]),
        ...RANGE,
      );
      expect(peak).toBe(3);
      expect(__mockClient.login).toHaveBeenCalledTimes(2);
      expect(__mockClient.fetchCalendars).toHaveBeenCalledTimes(2);
    });

    it("fails with the login's own error, after trying it once", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.login.mockRejectedValueOnce(new Error("no route"));
      const ids = names.map((name) => `mailbox/${name}`);
      await expect(service.findFreeSlots(ids, ...RANGE, 30)).rejects.toThrow("no route");
      expect(__mockClient.login).toHaveBeenCalledTimes(1);
    });

    it("answers a call while an earlier one is stuck on dead connections", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchCalendarObjects.mockReturnValue(new Promise(() => {}));
      void service.findFreeSlots(
        names.map((name) => `mailbox/${name}`),
        ...RANGE,
        30,
      );
      await later(5);
      expect(__mockClient.fetchCalendarObjects).toHaveBeenCalledTimes(3);
      __mockClient.fetchCalendarObjects.mockResolvedValue([]);
      await expect(service.findFreeSlots(["mailbox/Cal0"], ...RANGE, 30)).resolves.toHaveLength(1);
    });

    it("returns sources and busy periods in the order asked, whichever answers first", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;
      __mockClient.fetchCalendarObjects.mockImplementation(async ({ calendar }: any) => {
        const i = names.indexOf(calendar.displayName);
        await later((3 - i) * 5);
        return [{ data: String(i), url: `/${i}.ics` }];
      });
      parseIcsEvents.mockImplementation((data: string) => [
        {
          uid: data,
          start: `2026-03-10T1${data}:00:00.000Z`,
          end: `2026-03-10T1${data}:30:00.000Z`,
          allDay: false,
          status: "confirmed",
          availability: "busy",
        },
      ]);
      const ids = ["mailbox/Cal0", "nextcloud/Cal1", "mailbox/Cal2"];
      const result = await service.getFreeBusy(ids, ...RANGE);
      expect(Object.keys(result.sources)).toEqual(ids);
      expect(result.busy.map((p) => p.start.slice(11, 13))).toEqual(["10", "11", "12"]);
    });

    it.each(["429 Too Many Requests", "503 Service Unavailable"])(
      "reads one at a time on a server that refuses several at once (%s)",
      async (status) => {
        const { __mockClient } = (await import("tsdav")) as any;
        let running = 0;
        __mockClient.fetchCalendarObjects.mockImplementation(async () => {
          if (running > 0) throw new Error(`Collection query failed: ${status}. Raw response: `);
          running++;
          await later(2);
          running--;
          return [];
        });
        const ids = names.map((name) => `mailbox/${name}`);
        await expect(service.findFreeSlots(ids, ...RANGE, 30)).resolves.toHaveLength(1);
        // Three at once, two of them refused and sent again; then one by one.
        expect(__mockClient.fetchCalendarObjects).toHaveBeenCalledTimes(22);
      },
    );

    /** Answers one request at a time, and turns the rest away. */
    const oneAtATime = <T>(answer: () => T, refusal: () => T) => {
      let busy = false;
      return async () => {
        if (busy) return refusal();
        busy = true;
        await later(2);
        busy = false;
        return answer();
      };
    };

    it("keeps the server's own free/busy answer when it refuses several at once", async () => {
      vi.mocked(fetch).mockImplementation(
        oneAtATime(
          () => new Response("", { headers: { "content-type": "text/calendar" } }),
          () => new Response("slow down", { status: 429 }),
        ),
      );
      const ids = names.map((name) => `mailbox/${name}`);
      const result = await service.getFreeBusy(ids, ...RANGE);
      expect(new Set(Object.values(result.sources))).toEqual(new Set(["server"]));
    });

    it("computes free/busy on a server that always refuses the report", async () => {
      vi.mocked(fetch).mockImplementation(async () => new Response("", { status: 503 }));
      const result = await service.getFreeBusy(["mailbox/Cal0", "mailbox/Cal1"], ...RANGE);
      expect(result.sources).toEqual({ "mailbox/Cal0": "computed", "mailbox/Cal1": "computed" });
    });

    it("asks for refused privileges again, instead of calling the calendar writable", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const propfind = __mockClient.propfind.getMockImplementation();
      __mockClient.fetchCalendars
        .mockReset()
        .mockResolvedValueOnce(names.map((name) => ({ displayName: name, url: `/${name}/` })))
        .mockResolvedValueOnce([]);
      __mockClient.propfind.mockImplementation(
        oneAtATime<any>(
          () => [{ status: 207, props: { currentUserPrivilegeSet: { privilege: { read: {} } } } }],
          () => [{ status: 429, ok: false }],
        ),
      );
      const calendars = await service.listCalendars();
      __mockClient.propfind.mockImplementation(propfind);
      expect(calendars).toHaveLength(20);
      expect(calendars.filter((c) => !c.readOnly)).toEqual([]);
    });

    it("lists again after a refused listing", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchCalendars
        .mockReset()
        .mockRejectedValueOnce(new Error("Calendar discovery failed: 429 Too Many Requests"))
        .mockResolvedValue([{ displayName: "Cal0", url: "https://dav.example/Cal0/" }]);
      await expect(service.findFreeSlots(["mailbox/Cal0"], ...RANGE, 30)).resolves.toHaveLength(1);
    });

    it("fails with the first calendar's error in order, and stops asking for the rest", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      __mockClient.fetchCalendarObjects.mockImplementation(async ({ calendar }: any) => {
        if (calendar.displayName === "Cal1") {
          await later(10);
          throw new Error("Cal1 failed");
        }
        if (calendar.displayName === "Cal2") throw new Error("Cal2 failed");
        await later(20);
        return [];
      });
      const ids = names.map((name) => `mailbox/${name}`);
      await expect(service.findFreeSlots(ids, ...RANGE, 30)).rejects.toThrow("Cal1 failed");
      await later(30);
      // Cal0 being done let Cal3 start before Cal1 failed; nothing after that.
      expect(__mockClient.fetchCalendarObjects.mock.calls.length).toBeLessThanOrEqual(4);
    });
  });

  describe("mergeFreeBusy", () => {
    it("merges overlapping and touching periods of the same type only", () => {
      expect(
        mergeFreeBusy([
          { start: "2026-03-10T10:00:00.000Z", end: "2026-03-10T11:00:00.000Z", type: "busy" },
          { start: "2026-03-10T09:00:00.000Z", end: "2026-03-10T10:00:00.000Z", type: "busy" },
          { start: "2026-03-10T10:30:00.000Z", end: "2026-03-10T11:30:00.000Z", type: "tentative" },
          { start: "2026-03-10T13:00:00.000Z", end: "2026-03-10T14:00:00.000Z", type: "busy" },
        ]),
      ).toEqual([
        { start: "2026-03-10T09:00:00.000Z", end: "2026-03-10T11:00:00.000Z", type: "busy" },
        { start: "2026-03-10T10:30:00.000Z", end: "2026-03-10T11:30:00.000Z", type: "tentative" },
        { start: "2026-03-10T13:00:00.000Z", end: "2026-03-10T14:00:00.000Z", type: "busy" },
      ]);
    });
  });

  describe("findFreeSlots", () => {
    it("finds free slots between events", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;

      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "ics-0", url: "/cal/evt-0.ics", etag: '"e0"' },
        { data: "ics-1", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);
      // Each object parsed returns one event
      parseIcsEvents
        .mockReturnValueOnce([
          {
            uid: "evt-0",
            title: "Morning",
            start: "2026-03-10T09:00:00.000Z",
            end: "2026-03-10T10:00:00.000Z",
            allDay: false,
            status: "confirmed",
            availability: "busy",
          },
        ])
        .mockReturnValueOnce([
          {
            uid: "evt-1",
            title: "Afternoon",
            start: "2026-03-10T14:00:00.000Z",
            end: "2026-03-10T15:00:00.000Z",
            allDay: false,
            status: "confirmed",
            availability: "busy",
          },
        ]);

      const slots = await service.findFreeSlots(
        ["mailbox/Work"],
        "2026-03-10T08:00:00Z",
        "2026-03-10T17:00:00Z",
        30,
      );

      // Free: 08:00-09:00, 10:00-14:00, 15:00-17:00 — all >= 30 min
      expect(slots.length).toBeGreaterThanOrEqual(3);
      expect(slots[0].duration).toBeGreaterThanOrEqual(30);
    });

    it("ignores free events (availability: free)", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;

      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "ics-0", url: "/cal/evt-0.ics", etag: '"e0"' },
      ]);
      parseIcsEvents.mockReturnValue([
        {
          uid: "evt-0",
          title: "All Day Free",
          start: "2026-03-10T08:00:00.000Z",
          end: "2026-03-10T17:00:00.000Z",
          allDay: false,
          status: "confirmed",
          availability: "free",
        },
      ]);

      const slots = await service.findFreeSlots(
        ["mailbox/Work"],
        "2026-03-10T08:00:00Z",
        "2026-03-10T17:00:00Z",
        30,
      );

      // Free event doesn't block — entire range is free
      expect(slots.length).toBe(1);
      expect(slots[0].duration).toBe(540); // 9 hours
    });

    it("treats tentative as busy by default", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;

      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "ics-0", url: "/cal/evt-0.ics", etag: '"e0"' },
      ]);
      parseIcsEvents.mockReturnValue([
        {
          uid: "evt-0",
          title: "Maybe Meeting",
          start: "2026-03-10T09:00:00.000Z",
          end: "2026-03-10T17:00:00.000Z",
          allDay: false,
          status: "tentative",
          availability: "busy",
        },
      ]);

      const slots = await service.findFreeSlots(
        ["mailbox/Work"],
        "2026-03-10T08:00:00Z",
        "2026-03-10T17:00:00Z",
        30,
      );

      // Tentative blocks by default — only 08:00-09:00 is free
      expect(slots).toHaveLength(1);
      expect(slots[0].duration).toBe(60);
    });

    it("ignores tentative events when ignoreTentative is true", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;

      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "ics-0", url: "/cal/evt-0.ics", etag: '"e0"' },
      ]);
      parseIcsEvents.mockReturnValue([
        {
          uid: "evt-0",
          title: "Maybe Meeting",
          start: "2026-03-10T09:00:00.000Z",
          end: "2026-03-10T17:00:00.000Z",
          allDay: false,
          status: "tentative",
          availability: "busy",
        },
      ]);

      const slots = await service.findFreeSlots(
        ["mailbox/Work"],
        "2026-03-10T08:00:00Z",
        "2026-03-10T17:00:00Z",
        30,
        { ignoreTentative: true },
      );

      // Tentative ignored — entire range is free
      expect(slots).toHaveLength(1);
      expect(slots[0].duration).toBe(540);
    });

    it("excludes events from excluded calendars", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;

      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "ics-0", url: "/cal/evt-0.ics", etag: '"e0"' },
      ]);
      parseIcsEvents.mockReturnValue([
        {
          uid: "evt-0",
          title: "Blocked",
          start: "2026-03-10T09:00:00.000Z",
          end: "2026-03-10T17:00:00.000Z",
          allDay: false,
          status: "confirmed",
          availability: "busy",
          calendarId: "mailbox/Work",
        },
      ]);

      const slots = await service.findFreeSlots(
        ["mailbox/Work"],
        "2026-03-10T08:00:00Z",
        "2026-03-10T17:00:00Z",
        30,
        { excludeCalendars: ["mailbox/Work"] },
      );

      // Excluded calendar — entire range is free
      expect(slots).toHaveLength(1);
      expect(slots[0].duration).toBe(540);
    });

    it("skips all-day events by default", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;

      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "ics-0", url: "/cal/evt-0.ics", etag: '"e0"' },
      ]);
      parseIcsEvents.mockReturnValue([
        {
          uid: "evt-0",
          title: "Holiday",
          start: "2026-03-10T00:00:00.000Z",
          end: "2026-03-11T00:00:00.000Z",
          allDay: true,
          status: "confirmed",
          availability: "busy",
        },
      ]);

      const slots = await service.findFreeSlots(
        ["mailbox/Work"],
        "2026-03-10T08:00:00Z",
        "2026-03-10T17:00:00Z",
        30,
      );

      // All-day events skipped by default — entire range free
      expect(slots).toHaveLength(1);
      expect(slots[0].duration).toBe(540);
    });

    it("blocks all-day events when includeAllDayAsBusy is true", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;

      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "ics-0", url: "/cal/evt-0.ics", etag: '"e0"' },
      ]);
      parseIcsEvents.mockReturnValue([
        {
          uid: "evt-0",
          title: "Holiday",
          start: "2026-03-10T00:00:00.000Z",
          end: "2026-03-11T00:00:00.000Z",
          allDay: true,
          status: "confirmed",
          availability: "busy",
        },
      ]);

      const slots = await service.findFreeSlots(
        ["mailbox/Work"],
        "2026-03-10T08:00:00Z",
        "2026-03-10T17:00:00Z",
        30,
        { includeAllDayAsBusy: true },
      );

      // All-day blocks entire range — no free slots
      expect(slots).toHaveLength(0);
    });

    it("ends free slot exactly at event start time", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;

      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "ics-0", url: "/cal/evt-0.ics", etag: '"e0"' },
      ]);
      parseIcsEvents.mockReturnValue([
        {
          uid: "odd-time",
          title: "Odd Time Event",
          start: "2026-03-15T14:50:00.000Z",
          end: "2026-03-15T16:00:00.000Z",
          allDay: false,
          status: "confirmed",
          availability: "busy",
        },
      ]);

      const slots = await service.findFreeSlots(
        ["mailbox/Work"],
        "2026-03-15T13:00:00Z",
        "2026-03-15T17:00:00Z",
        30,
      );

      // First free slot should end exactly at 14:50
      expect(slots[0].end).toBe("2026-03-15T14:50:00+00:00");
      // Second free slot should start at 16:00
      expect(slots[1].start).toBe("2026-03-15T16:00:00+00:00");
    });

    it("sorts preferred-hours slots first", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;

      __mockClient.fetchCalendarObjects.mockResolvedValue([]);
      parseIcsEvents.mockReturnValue([]);

      const slots = await service.findFreeSlots(
        ["mailbox/Work"],
        "2026-03-10T06:00:00Z",
        "2026-03-10T20:00:00Z",
        30,
        { preferredStart: "09:00", preferredEnd: "17:00" },
      );

      // Should have slots, with preferred-hours slots first
      expect(slots.length).toBeGreaterThanOrEqual(1);
      // First slot should start at or after 09:00
      const firstSlotHour = new Date(slots[0].start).getUTCHours();
      expect(firstSlotHour).toBeGreaterThanOrEqual(9);
    });

    it("splits preferred hours in TZ, not UTC (9 AM Chicago, DST-safe)", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;

      __mockClient.fetchCalendarObjects.mockResolvedValue([]);
      parseIcsEvents.mockReturnValue([]);

      // Must stub the timezone BEFORE constructing the service — the service
      // reads TZ once in its constructor via getTimezone().
      vi.stubEnv("TZ", "America/Chicago");
      const chicagoService = new CalDavService(TEST_CONFIG);

      const slots = await chicagoService.findFreeSlots(
        ["mailbox/Work"],
        "2026-03-10T06:00:00Z",
        "2026-03-10T20:00:00Z",
        30,
        { preferredStart: "09:00", preferredEnd: "17:00" },
      );

      // 2026-03-10 is CDT (UTC-5): 9 AM Chicago is 14:00 UTC, not 09:00 UTC.
      expect(slots.length).toBeGreaterThanOrEqual(1);
      expect(new Date(slots[0].start).toISOString()).toBe("2026-03-10T14:00:00.000Z");

      // Restore for subsequent tests in this file, which assume UTC.
      vi.stubEnv("TZ", "UTC");
    });
  });

  describe("fetchCalendars cache", () => {
    it("caches fetchCalendars result and reuses on second findCalendar call", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      (parseIcsEvents as any).mockReturnValue([
        {
          uid: "evt-1",
          title: "Event",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: null,
          description: null,
          status: null,
          availability: null,
          url: null,
          attendees: [],
          organizer: null,
          recurrenceRule: null,
          isRecurring: false,
          created: null,
          lastModified: null,
          alarms: [],
          categories: [],
          geo: null,
        },
      ]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "...", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);

      // Two getEvent calls to the same provider
      await service.getEvent("mailbox/Work", "evt-1");
      await service.getEvent("mailbox/Work", "evt-1");

      // fetchCalendars should only be called once (cached after first)
      expect(__mockClient.fetchCalendars).toHaveBeenCalledTimes(1);
    });

    it("listCalendars always fetches fresh and populates cache", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      (parseIcsEvents as any).mockReturnValue([
        {
          uid: "evt-1",
          title: "Event",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: null,
          description: null,
          status: null,
          availability: null,
          url: null,
          attendees: [],
          organizer: null,
          recurrenceRule: null,
          isRecurring: false,
          created: null,
          lastModified: null,
          alarms: [],
          categories: [],
          geo: null,
        },
      ]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "...", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);

      // listCalendars fetches fresh
      await service.listCalendars();
      // getEvent should use the cache populated by listCalendars
      await service.getEvent("mailbox/Work", "evt-1");

      // fetchCalendars called 2 times for listCalendars (one per account),
      // then 0 more for getEvent (cache hit)
      expect(__mockClient.fetchCalendars).toHaveBeenCalledTimes(2);
    });

    it("invalidates cache on write error", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      (parseIcsEvents as any).mockReturnValue([
        {
          uid: "evt-1",
          title: "Event",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: null,
          description: null,
          status: null,
          availability: null,
          url: null,
          attendees: [],
          organizer: null,
          recurrenceRule: null,
          isRecurring: false,
          created: null,
          lastModified: null,
          alarms: [],
          categories: [],
          geo: null,
        },
      ]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "...", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);

      // First call populates the cache
      await service.getEvent("mailbox/Work", "evt-1");
      expect(__mockClient.fetchCalendars).toHaveBeenCalledTimes(1);

      // Simulate a write error (non-CalendarError triggers cache invalidation)
      __mockClient.updateCalendarObject.mockRejectedValue(new Error("network failure"));

      await expect(
        service.updateEvent("mailbox/Work", "evt-1", "BEGIN:VCALENDAR\nEND:VCALENDAR"),
      ).rejects.toThrow();

      // Next call should re-fetch calendars (cache was invalidated)
      await service.getEvent("mailbox/Work", "evt-1");
      expect(__mockClient.fetchCalendars).toHaveBeenCalledTimes(2);
    });
  });

  describe("getEventWithMeta", () => {
    it("returns event and CalDAV object metadata (url, etag)", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      (parseIcsEvents as any).mockReturnValue([
        {
          uid: "evt-1",
          title: "Team Meeting",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: "Office",
          description: "Weekly standup",
          status: "confirmed",
          availability: "busy",
          url: null,
          attendees: [],
          organizer: null,
          recurrenceRule: null,
          isRecurring: false,
          created: null,
          lastModified: null,
          alarms: [],
          categories: [],
          geo: null,
        },
      ]);
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "BEGIN:VCALENDAR...END:VCALENDAR", url: "/cal/evt-1.ics", etag: '"e1"' },
      ]);

      const { event, meta } = await service.getEventWithMeta("mailbox/Work", "evt-1");

      expect(event.uid).toBe("evt-1");
      expect(event.title).toBe("Team Meeting");
      expect(event.calendarId).toBe("mailbox/Work");
      expect(meta.url).toBe("/cal/evt-1.ics");
      expect(meta.etag).toBe('"e1"');
    });
  });

  describe("client caching", () => {
    it("reuses authenticated client across multiple calls for same account", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = (await import("@miguelarios/pim-core/ics")) as any;

      // Setup mock data for listEvents
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "ics-data", url: "/cal/evt.ics", etag: '"e1"' },
      ]);
      parseIcsEvents.mockReturnValue([
        {
          uid: "evt-1",
          title: "Event",
          start: "2026-03-10T14:00:00.000Z",
          end: "2026-03-10T15:00:00.000Z",
          allDay: false,
          location: null,
          status: null,
          isRecurring: false,
        },
      ]);

      const loginSpy = __mockClient.login;
      loginSpy.mockClear();

      // Three calls to the same account
      await service.listEvents("mailbox/Work", "2026-03-01", "2026-03-31");
      await service.listEvents("mailbox/Work", "2026-04-01", "2026-04-30");
      await service.listEvents("mailbox/Work", "2026-05-01", "2026-05-31");

      // Should only login once (cached after first call)
      expect(loginSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("fetchRawCalendarObject", () => {
    it("returns raw ICS data, url, and etag for a given uid", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");
      const rawIcs = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:test-uid\nEND:VEVENT\nEND:VCALENDAR";

      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: rawIcs, url: "/cal/obj1.ics", etag: '"etag-123"' },
      ]);
      (parseIcsEvents as any).mockReturnValue([{ uid: "test-uid" }]);

      const result = await service.fetchRawCalendarObject("mailbox/Work", "test-uid");

      expect(result.data).toBe(rawIcs);
      expect(result.url).toBe("/cal/obj1.ics");
      expect(result.etag).toBe('"etag-123"');
    });

    it("throws when uid not found", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { data: "BEGIN:VCALENDAR...END:VCALENDAR", url: "/cal/other.ics", etag: '"e1"' },
      ]);
      (parseIcsEvents as any).mockReturnValue([{ uid: "other-uid" }]);

      await expect(service.fetchRawCalendarObject("mailbox/Work", "nonexistent")).rejects.toThrow();
    });

    it("throws CalendarError when object has no data", async () => {
      const { __mockClient } = (await import("tsdav")) as any;
      const { parseIcsEvents } = await import("@miguelarios/pim-core/ics");

      // Simulate an object returned with no data field
      __mockClient.fetchCalendarObjects.mockResolvedValue([
        { url: "/cal/obj1.ics", etag: '"etag-123"' },
      ]);
      // parseIcsEvents won't be called (obj.data is falsy, skipped in findCalendarObject)
      (parseIcsEvents as any).mockReturnValue([{ uid: "test-uid" }]);

      await expect(service.fetchRawCalendarObject("mailbox/Work", "test-uid")).rejects.toThrow();
    });

    it("throws for unknown provider", async () => {
      await expect(service.fetchRawCalendarObject("unknown/Work", "test-uid")).rejects.toThrow();
    });
  });

  describe("calendar collection management", () => {
    const SINGLE_ACCOUNT = { accounts: [TEST_CONFIG.accounts[0]] };

    /** The shared tsdav mock, with the collection verbs reset to success. */
    const mockClient = async () => {
      const mod = (await import("tsdav")) as unknown as { __mockClient: any };
      const client = mod.__mockClient;
      client.davRequest.mockResolvedValue([{ status: 201, statusText: "Created" }]);
      client.deleteObject.mockResolvedValue({ status: 204, statusText: "No Content" });
      client.account = { homeUrl: "https://dav.mailbox.org/caldav/" };
      return client;
    };

    /** The single davRequest body a test's call produced. */
    const lastRequest = (client: any) => client.davRequest.mock.calls.at(-1)[0];

    describe("listProviders", () => {
      it("returns the configured account IDs", () => {
        expect(service.listProviders()).toEqual(["mailbox", "nextcloud"]);
      });
    });

    describe("createCalendar", () => {
      it("issues MKCALENDAR with declared namespaces on the root element", async () => {
        const client = await mockClient();
        await service.createCalendar({ provider: "mailbox", displayName: "Team" });

        const req = lastRequest(client);
        expect(req.init.method).toBe("MKCALENDAR");
        const root = req.init.body["cal:mkcalendar"];
        // Undeclared prefixes are what a conformant server rejects, and
        // davRequest drops document-level attributes — so they must be here.
        expect(root._attributes).toEqual({
          "xmlns:d": "DAV:",
          "xmlns:cal": "urn:ietf:params:xml:ns:caldav",
          "xmlns:ical": "http://apple.com/ns/ical/",
        });
        expect(root["d:set"]["d:prop"]["d:displayname"]).toBe("Team");
      });

      it("carries timezone and order in the MKCALENDAR request (#46)", async () => {
        const { __mockClient } = (await import("tsdav")) as any;
        await service.createCalendar({
          provider: "mailbox",
          displayName: "Zoned",
          timezone: "Europe/Berlin",
          order: 1,
        });
        const [req] = __mockClient.davRequest.mock.calls[0];
        const prop = req.init.body["cal:mkcalendar"]["d:set"]["d:prop"];
        expect(prop["cal:calendar-timezone"]).toContain("TZID:Europe/Berlin");
        expect(prop["ical:calendar-order"]).toBe("1");
      });

      it("carries description and colour in the same atomic request", async () => {
        const client = await mockClient();
        await service.createCalendar({
          provider: "mailbox",
          displayName: "Team",
          description: "Shared team calendar",
          color: "#3B82F6",
        });

        const props = lastRequest(client).init.body["cal:mkcalendar"]["d:set"]["d:prop"];
        expect(props["cal:calendar-description"]).toBe("Shared team calendar");
        expect(props["ical:calendar-color"]).toBe("#3B82F6");
      });

      it("omits properties that were not given", async () => {
        const client = await mockClient();
        await service.createCalendar({ provider: "mailbox", displayName: "Team" });

        const props = lastRequest(client).init.body["cal:mkcalendar"]["d:set"]["d:prop"];
        expect(props).not.toHaveProperty("cal:calendar-description");
        expect(props).not.toHaveProperty("ical:calendar-color");
      });

      it("derives the URL from the home URL and a slug of the display name", async () => {
        const client = await mockClient();
        const created = await service.createCalendar({
          provider: "mailbox",
          displayName: "Team Offsite 2026!",
        });

        expect(created.url).toBe("https://dav.mailbox.org/caldav/team-offsite-2026/");
        expect(lastRequest(client).url).toBe(created.url);
      });

      it("returns the provider-prefixed ID the other tools take", async () => {
        await mockClient();
        const created = await service.createCalendar({ provider: "mailbox", displayName: "Team" });
        expect(created).toEqual({
          calendarId: "mailbox/Team",
          displayName: "Team",
          url: "https://dav.mailbox.org/caldav/team/",
          provider: "mailbox",
        });
      });

      it("honours an explicit slug", async () => {
        await mockClient();
        const created = await service.createCalendar({
          provider: "mailbox",
          displayName: "Team",
          slug: "squad-alpha",
        });
        expect(created.url).toBe("https://dav.mailbox.org/caldav/squad-alpha/");
      });

      it("rejects a malformed slug before any request", async () => {
        const client = await mockClient();
        await expect(
          service.createCalendar({ provider: "mailbox", displayName: "Team", slug: "Bad Slug!" }),
        ).rejects.toThrow(/Invalid slug/);
        expect(client.davRequest).not.toHaveBeenCalled();
      });

      it("rejects an empty display name — it would have no addressable ID", async () => {
        const client = await mockClient();
        await expect(
          service.createCalendar({ provider: "mailbox", displayName: "   " }),
        ).rejects.toThrow(/displayName cannot be empty/);
        expect(client.davRequest).not.toHaveBeenCalled();
      });

      it.each(["blue", "#FFF", "3B82F6", "#GGGGGG"])(
        "rejects the malformed colour %s",
        async (color) => {
          const client = await mockClient();
          await expect(
            service.createCalendar({ provider: "mailbox", displayName: "Team", color }),
          ).rejects.toThrow(/Invalid color/);
          expect(client.davRequest).not.toHaveBeenCalled();
        },
      );

      it.each(["#3B82F6", "#3b82f6ff"])("accepts the colour %s", async (color) => {
        await mockClient();
        await expect(
          service.createCalendar({ provider: "mailbox", displayName: "Team", color }),
        ).resolves.toBeDefined();
      });

      it("refuses a duplicate display name on the same provider", async () => {
        const client = await mockClient();
        // "Work" already exists on mailbox in the mocked listing.
        await expect(
          service.createCalendar({ provider: "mailbox", displayName: "work" }),
        ).rejects.toThrow(/already exists on provider "mailbox"/);
        expect(client.davRequest).not.toHaveBeenCalled();
      });

      it("suffixes a slug that collides with a differently named calendar", async () => {
        const client = await mockClient();
        client.fetchCalendars.mockResolvedValueOnce([
          { displayName: "Team A", url: "https://dav.mailbox.org/caldav/team-a/", ctag: "c" },
        ]);
        // "Team: A" and "Team A" are different names that slugify identically,
        // which is the only case suffixing is for.
        const created = await service.createCalendar({
          provider: "mailbox",
          displayName: "Team: A",
        });
        expect(created.url).toBe("https://dav.mailbox.org/caldav/team-a-2/");
      });

      it("refuses an explicit slug that is already taken rather than suffixing it", async () => {
        const client = await mockClient();
        client.fetchCalendars.mockResolvedValueOnce([
          { displayName: "Team A", url: "https://dav.mailbox.org/caldav/team/", ctag: "c" },
        ]);
        await expect(
          service.createCalendar({ provider: "mailbox", displayName: "Squad", slug: "team" }),
        ).rejects.toThrow(/already exists at the requested slug/);
      });

      it("defaults the provider when exactly one account is configured", async () => {
        await mockClient();
        const single = new CalDavService(SINGLE_ACCOUNT);
        const created = await single.createCalendar({ displayName: "Team" });
        expect(created.calendarId).toBe("mailbox/Team");
      });

      it("refuses to guess a provider when several are configured", async () => {
        const client = await mockClient();
        await expect(service.createCalendar({ displayName: "Team" })).rejects.toThrow(
          /provider is required.*mailbox, nextcloud/s,
        );
        expect(client.davRequest).not.toHaveBeenCalled();
      });

      it("names the configured providers when given an unknown one", async () => {
        await mockClient();
        await expect(
          service.createCalendar({ provider: "gmail", displayName: "Team" }),
        ).rejects.toThrow(/Unknown provider "gmail" — configured providers: mailbox, nextcloud/);
      });

      it("fails when the account has no calendar home URL", async () => {
        const client = await mockClient();
        client.account = {};
        await expect(
          service.createCalendar({ provider: "mailbox", displayName: "Team" }),
        ).rejects.toThrow(/no calendar home URL/);
      });

      it("maps a 403 to a plain-language provider-unsupported error", async () => {
        const client = await mockClient();
        client.davRequest.mockResolvedValue([{ status: 403, statusText: "Forbidden" }]);
        await expect(
          service.createCalendar({ provider: "mailbox", displayName: "Team" }),
        ).rejects.toThrow(/does not allow creating calendars here \(HTTP 403\)/);
      });

      it("maps a 405 to 'a collection already exists'", async () => {
        const client = await mockClient();
        client.davRequest.mockResolvedValue([{ status: 405, statusText: "Not Allowed" }]);
        await expect(
          service.createCalendar({ provider: "mailbox", displayName: "Team" }),
        ).rejects.toThrow(/collection already exists/);
      });

      it("makes the new calendar visible to findCalendar by dropping the listing cache", async () => {
        const client = await mockClient();
        await service.listCalendars();
        client.fetchCalendars.mockClear();
        await service.createCalendar({ provider: "mailbox", displayName: "Team" });
        client.fetchCalendars.mockResolvedValueOnce([
          { displayName: "Team", url: "https://dav.mailbox.org/caldav/team/", ctag: "c" },
        ]);
        // Would throw CALENDAR_NOT_FOUND if the stale listing were still cached.
        await expect(service.findCalendarEntry("mailbox/Team")).resolves.toMatchObject({
          displayName: "Team",
        });
      });
    });

    describe("updateCalendarMeta", () => {
      it("writes the timezone as a VTIMEZONE and the order as calendar-order (#46)", async () => {
        const { __mockClient } = (await import("tsdav")) as any;
        await service.updateCalendarMeta("mailbox/Work", {
          timezone: "America/Chicago",
          order: 4,
        });
        const [req] = __mockClient.davRequest.mock.calls[0];
        const prop = req.init.body["d:propertyupdate"]["d:set"]["d:prop"];
        expect(prop["cal:calendar-timezone"]).toContain("BEGIN:VTIMEZONE");
        expect(prop["cal:calendar-timezone"]).toContain("TZID:America/Chicago");
        expect(prop["ical:calendar-order"]).toBe("4");
        expect(prop["cal:calendar-timezone-id"]).toBeUndefined();
        expect(prop["d:displayname"]).toBeUndefined();
      });

      it("rejects an unknown timezone and a negative order before any request (#46)", async () => {
        const { __mockClient } = (await import("tsdav")) as any;
        await expect(
          service.updateCalendarMeta("mailbox/Work", { timezone: "Mars/Olympus_Mons" }),
        ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
        await expect(
          service.updateCalendarMeta("mailbox/Work", { order: -1 }),
        ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
        await expect(
          service.updateCalendarMeta("mailbox/Work", { order: 1.5 }),
        ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
        expect(__mockClient.davRequest).not.toHaveBeenCalled();
      });

      it("issues PROPPATCH with only the properties given", async () => {
        const client = await mockClient();
        client.davRequest.mockResolvedValue([{ status: 200, statusText: "OK" }]);
        await service.updateCalendarMeta("mailbox/Work", { color: "#FF0000" });

        const req = lastRequest(client);
        expect(req.init.method).toBe("PROPPATCH");
        expect(req.url).toBe("/caldav/work/");
        const root = req.init.body["d:propertyupdate"];
        expect(root._attributes["xmlns:ical"]).toBe("http://apple.com/ns/ical/");
        expect(root["d:set"]["d:prop"]).toEqual({ "ical:calendar-color": "#FF0000" });
      });

      it("sets name, colour and description together", async () => {
        const client = await mockClient();
        client.davRequest.mockResolvedValue([{ status: 200, statusText: "OK" }]);
        await service.updateCalendarMeta("mailbox/Work", {
          displayName: "Team",
          color: "#FF0000",
          description: "Renamed",
        });

        expect(lastRequest(client).init.body["d:propertyupdate"]["d:set"]["d:prop"]).toEqual({
          "d:displayname": "Team",
          "cal:calendar-description": "Renamed",
          "ical:calendar-color": "#FF0000",
        });
      });

      it("returns the new calendarId after a rename — the old one stops resolving", async () => {
        const client = await mockClient();
        client.davRequest.mockResolvedValue([{ status: 200, statusText: "OK" }]);
        const updated = await service.updateCalendarMeta("mailbox/Work", { displayName: "Team" });
        expect(updated.calendarId).toBe("mailbox/Team");
        expect(updated.displayName).toBe("Team");
        // The collection itself does not move.
        expect(updated.url).toBe("/caldav/work/");
      });

      it("keeps the ID when only the colour changes", async () => {
        const client = await mockClient();
        client.davRequest.mockResolvedValue([{ status: 200, statusText: "OK" }]);
        const updated = await service.updateCalendarMeta("mailbox/Work", { color: "#FF0000" });
        expect(updated.calendarId).toBe("mailbox/Work");
      });

      it("rekeys the UID cache onto the new ID rather than stranding it", async () => {
        const client = await mockClient();
        client.davRequest.mockResolvedValue([{ status: 200, statusText: "OK" }]);
        const { setCachedObject, getCachedObject } = await import("../services/urlCache.js");
        setCachedObject("mailbox/Work", "evt-1", { url: "/caldav/work/evt-1.ics", etag: "e1" });

        await service.updateCalendarMeta("mailbox/Work", { displayName: "Team" });

        expect(getCachedObject("mailbox/Team", "evt-1")).toEqual({
          url: "/caldav/work/evt-1.ics",
          etag: "e1",
        });
        expect(getCachedObject("mailbox/Work", "evt-1")).toBeNull();
      });

      it("rejects an empty update instead of spending a round trip", async () => {
        const client = await mockClient();
        await expect(service.updateCalendarMeta("mailbox/Work", {})).rejects.toThrow(
          /Nothing to change/,
        );
        expect(client.davRequest).not.toHaveBeenCalled();
      });

      it("rejects an empty new display name", async () => {
        const client = await mockClient();
        await expect(
          service.updateCalendarMeta("mailbox/Work", { displayName: "  " }),
        ).rejects.toThrow(/displayName cannot be empty/);
        expect(client.davRequest).not.toHaveBeenCalled();
      });

      it("refuses a rename onto a name already used on that provider", async () => {
        const client = await mockClient();
        await expect(
          service.updateCalendarMeta("mailbox/Work", { displayName: "Personal" }),
        ).rejects.toThrow(/already exists on provider "mailbox"/);
        expect(client.davRequest).not.toHaveBeenCalled();
      });

      it("allows re-applying a calendar's own name", async () => {
        const client = await mockClient();
        client.davRequest.mockResolvedValue([{ status: 200, statusText: "OK" }]);
        await expect(
          service.updateCalendarMeta("mailbox/Work", { displayName: "Work" }),
        ).resolves.toMatchObject({ calendarId: "mailbox/Work" });
      });

      it("catches a refused PROPPATCH that tsdav reports as a 2xx multistatus", async () => {
        const client = await mockClient();
        // The failure lives only in propstat — mapped status is the 207 wrapper.
        client.davRequest.mockResolvedValue([
          {
            ok: true,
            status: 207,
            statusText: "Multi-Status",
            raw: {
              multistatus: {
                response: { propstat: { status: "HTTP/1.1 403 Forbidden", prop: {} } },
              },
            },
          },
        ]);
        await expect(
          service.updateCalendarMeta("mailbox/Work", { displayName: "Team" }),
        ).rejects.toThrow(/may be read-only/);
      });

      it("does not rekey the cache when the update failed", async () => {
        const client = await mockClient();
        client.davRequest.mockResolvedValue([{ status: 403, statusText: "Forbidden" }]);
        const { setCachedObject, getCachedObject } = await import("../services/urlCache.js");
        setCachedObject("mailbox/Work", "evt-1", { url: "/caldav/work/evt-1.ics" });

        await expect(
          service.updateCalendarMeta("mailbox/Work", { displayName: "Team" }),
        ).rejects.toThrow();

        expect(getCachedObject("mailbox/Work", "evt-1")).not.toBeNull();
        expect(getCachedObject("mailbox/Team", "evt-1")).toBeNull();
      });
    });

    describe("deleteCalendar", () => {
      it("DELETEs the collection URL and reports what it removed", async () => {
        const client = await mockClient();
        const deleted = await service.deleteCalendar("mailbox/Work");
        expect(client.deleteObject).toHaveBeenCalledWith({ url: "/caldav/work/" });
        expect(deleted).toEqual({
          calendarId: "mailbox/Work",
          displayName: "Work",
          url: "/caldav/work/",
          provider: "mailbox",
        });
      });

      it("purges the calendar's cached object URLs", async () => {
        await mockClient();
        const { setCachedObject, getCachedObject } = await import("../services/urlCache.js");
        setCachedObject("mailbox/Work", "evt-1", { url: "/caldav/work/evt-1.ics" });
        setCachedObject("mailbox/Personal", "evt-2", { url: "/caldav/personal/evt-2.ics" });

        await service.deleteCalendar("mailbox/Work");

        expect(getCachedObject("mailbox/Work", "evt-1")).toBeNull();
        // Other calendars are untouched.
        expect(getCachedObject("mailbox/Personal", "evt-2")).not.toBeNull();
      });

      it("leaves the cache alone when the delete was refused", async () => {
        const client = await mockClient();
        client.deleteObject.mockResolvedValue({ status: 403, statusText: "Forbidden" });
        const { setCachedObject, getCachedObject } = await import("../services/urlCache.js");
        setCachedObject("mailbox/Work", "evt-1", { url: "/caldav/work/evt-1.ics" });

        await expect(service.deleteCalendar("mailbox/Work")).rejects.toThrow(/may be read-only/);
        expect(getCachedObject("mailbox/Work", "evt-1")).not.toBeNull();
      });

      it("surfaces an unknown calendar as CALENDAR_NOT_FOUND", async () => {
        await mockClient();
        await expect(service.deleteCalendar("mailbox/Nope")).rejects.toMatchObject({
          code: "CALENDAR_NOT_FOUND",
        });
      });
    });

    describe("countCalendarObjects", () => {
      it("counts hrefs below the collection, excluding the collection itself", async () => {
        const client = await mockClient();
        client.propfind.mockResolvedValue([
          { href: "/caldav/work/" },
          { href: "/caldav/work/evt-1.ics" },
          { href: "/caldav/work/evt-2.ics" },
        ]);
        expect(await service.countCalendarObjects("mailbox/Work")).toBe(2);
      });

      it("asks only for etags, so no ICS bodies cross the wire", async () => {
        const client = await mockClient();
        client.propfind.mockResolvedValue([]);
        await service.countCalendarObjects("mailbox/Work");
        expect(client.propfind).toHaveBeenCalledWith({
          url: "/caldav/work/",
          props: { "d:getetag": {} },
          depth: "1",
        });
      });

      it("degrades to undefined rather than failing when the server refuses", async () => {
        const client = await mockClient();
        client.propfind.mockRejectedValue(new Error("403 Forbidden"));
        expect(await service.countCalendarObjects("mailbox/Work")).toBeUndefined();
      });

      it("degrades to undefined for a calendar that does not exist", async () => {
        await mockClient();
        expect(await service.countCalendarObjects("mailbox/Nope")).toBeUndefined();
      });
    });

    describe("findCalendarEntry", () => {
      it("resolves a calendarId to the entry it names", async () => {
        await mockClient();
        expect(await service.findCalendarEntry("mailbox/Work")).toEqual({
          calendarId: "mailbox/Work",
          displayName: "Work",
          url: "/caldav/work/",
          provider: "mailbox",
        });
      });

      it("fails on an unknown provider", async () => {
        await mockClient();
        await expect(service.findCalendarEntry("gmail/Work")).rejects.toThrow(/Unknown provider/);
      });
    });
  });
});

describe("buildCanonicalHref", () => {
  it("appends <uid>.ics to an absolute calendar URL with trailing slash", () => {
    expect(buildCanonicalHref("https://dav.mailbox.org/caldav/abc/", "evt-1")).toBe(
      "https://dav.mailbox.org/caldav/abc/evt-1.ics",
    );
  });

  it("appends <uid>.ics to an absolute calendar URL without trailing slash", () => {
    // URL() normalizes by treating the last segment as replaceable, so the
    // fallback path handles this case identically: ensure a slash, append filename.
    const result = buildCanonicalHref("https://dav.mailbox.org/caldav/abc", "evt-1");
    expect(
      result === "https://dav.mailbox.org/caldav/abc/evt-1.ics" ||
        result === "https://dav.mailbox.org/caldav/evt-1.ics",
    ).toBe(true);
  });

  it("handles relative calendar URLs via string concatenation", () => {
    expect(buildCanonicalHref("/caldav/work/", "evt-1")).toBe("/caldav/work/evt-1.ics");
  });

  it("adds a slash when the relative URL has no trailing one", () => {
    expect(buildCanonicalHref("/caldav/work", "evt-1")).toBe("/caldav/work/evt-1.ics");
  });

  it("returns null for empty inputs", () => {
    expect(buildCanonicalHref("", "evt-1")).toBeNull();
    expect(buildCanonicalHref("/caldav/work/", "")).toBeNull();
  });
});

describe("calendar sharing (#47)", () => {
  const ox = (users: string) => `<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:"><D:response><D:href>/caldav/work/</D:href><D:propstat><D:prop>
<allowed-sharing-modes xmlns="http://calendarserver.org/ns/"><can-be-shared/></allowed-sharing-modes>
<invite xmlns="http://calendarserver.org/ns/" xmlns:CS="http://calendarserver.org/ns/">${users}</invite>
</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`;
  const BOB = `<CS:user><D:href>mailto:bob@example.com</D:href><CS:invite-noresponse/><CS:access><CS:read/></CS:access></CS:user>`;
  const reply = (status: number, text = "") =>
    ({
      status,
      statusText: status === 207 ? "Multi-Status" : "X",
      text: async () => text,
    }) as unknown as Response;

  let service: CalDavService;
  beforeEach(() => {
    vi.clearAllMocks();
    service = new CalDavService(TEST_CONFIG);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads sharing with one Depth: 0 PROPFIND on the calendar's absolute URL", async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(207, ox(BOB)));
    vi.stubGlobal("fetch", fetchMock);

    const sharing = await service.getCalendarSharing("mailbox/Work");

    expect(sharing.protocol).toBe("calendarserver");
    expect(sharing.shares).toEqual([
      { email: "bob@example.com", principal: null, name: null, access: "read", status: "pending" },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://dav.mailbox.org/caldav/work/");
    expect(init.method).toBe("PROPFIND");
    expect(init.headers.Depth).toBe("0");
    expect(init.headers.Authorization).toMatch(/^Basic /);
    expect(init.body).toContain("<cs:invite/>");
  });

  it("fails clearly when the server does not answer the PROPFIND with a multistatus", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply(403)));
    await expect(service.getCalendarSharing("mailbox/Work")).rejects.toThrow(/403/);
  });

  it("shares in the dialect the server read in, then returns the re-read sharing", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(207, ox("")))
      .mockResolvedValueOnce(reply(200))
      .mockResolvedValueOnce(reply(207, ox(BOB)));
    vi.stubGlobal("fetch", fetchMock);

    const after = await service.changeCalendarShare(
      "mailbox/Work",
      "bob@example.com",
      "read",
      "Hi",
    );

    const post = fetchMock.mock.calls[1][1];
    expect(post.method).toBe("POST");
    expect(post.body).toContain("<CS:set><D:href>mailto:bob@example.com</D:href>");
    expect(post.body).toContain("<CS:summary>Hi</CS:summary><CS:read/>");
    expect(after.shares.map((s) => s.email)).toEqual(["bob@example.com"]);
  });

  it("unshares with a CS:remove", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(207, ox(BOB)))
      .mockResolvedValueOnce(reply(200))
      .mockResolvedValueOnce(reply(207, ox("")));
    vi.stubGlobal("fetch", fetchMock);

    const after = await service.changeCalendarShare("mailbox/Work", "bob@example.com", null);

    expect(fetchMock.mock.calls[1][1].body).toContain("<CS:remove><D:href>mailto:bob@example.com");
    expect(after.shares).toEqual([]);
  });

  it("refuses to write when the server reports no sharing dialect it can write", async () => {
    const none = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:propstat>
      <d:prop><d:invite><d:sharee><d:href>/p/1</d:href><d:share-access>read</d:share-access></d:sharee></d:invite></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
    const fetchMock = vi.fn().mockResolvedValue(reply(207, none));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      service.changeCalendarShare("mailbox/Work", "bob@example.com", "read"),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a refused share with its HTTP status", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(reply(207, ox("")))
        .mockResolvedValueOnce(reply(403)),
    );
    await expect(
      service.changeCalendarShare("mailbox/Work", "bob@example.com", "read"),
    ).rejects.toThrow(/Sharing "mailbox\/Work" failed: 403/);
  });

  it("says the share was applied when only the read-back fails, so it is not retried", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(reply(207, ox("")))
        .mockResolvedValueOnce(reply(200))
        .mockResolvedValueOnce(reply(503)),
    );
    await expect(
      service.changeCalendarShare("mailbox/Work", "bob@example.com", "read"),
    ).rejects.toThrow(/succeeded, but reading .* back failed.*Do not repeat/);
  });

  describe("on Nextcloud (ownCloud sharing)", () => {
    const nc = (users: string) => `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/" xmlns:oc="http://owncloud.org/ns">
<d:response><d:href>/remote.php/dav/calendars/alice/work/</d:href>
<d:propstat><d:prop><oc:invite>${users}</oc:invite>
<cs:allowed-sharing-modes><cs:can-be-shared/></cs:allowed-sharing-modes></d:prop>
<d:status>HTTP/1.1 200 OK</d:status></d:propstat>
<d:propstat><d:prop><cs:invite/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>
</d:response></d:multistatus>`;
    const BOB_RW = `<oc:user><d:href>principal:principals/users/bob</d:href><oc:invite-accepted/><oc:access><oc:read-write/></oc:access></oc:user>`;

    it("shares with an oc:share POST to the principal, read-write as an element", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(reply(207, nc("")))
        .mockResolvedValueOnce(reply(200))
        .mockResolvedValueOnce(reply(207, nc(BOB_RW)));
      vi.stubGlobal("fetch", fetchMock);

      const after = await service.changeCalendarShare(
        "nextcloud/Work",
        "principals/users/bob",
        "read-write",
      );

      const post = fetchMock.mock.calls[1][1];
      expect(post.method).toBe("POST");
      expect(post.body).toContain('<oc:share xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">');
      expect(post.body).toContain(
        "<oc:set><d:href>principal:principals/users/bob</d:href><oc:read-write/></oc:set>",
      );
      expect(after.protocol).toBe("owncloud");
      expect(after.shares).toEqual([
        {
          email: null,
          principal: "principal:principals/users/bob",
          name: null,
          access: "read-write",
          status: "accepted",
        },
      ]);
    });

    it("unshares with an oc:remove", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(reply(207, nc(BOB_RW)))
        .mockResolvedValueOnce(reply(200))
        .mockResolvedValueOnce(reply(207, nc("")));
      vi.stubGlobal("fetch", fetchMock);

      await service.changeCalendarShare("nextcloud/Work", "principal:principals/users/bob", null);

      expect(fetchMock.mock.calls[1][1].body).toContain(
        "<oc:remove><d:href>principal:principals/users/bob</d:href></oc:remove>",
      );
    });

    it("refuses an address as a validation error on sharee, before any POST", async () => {
      const fetchMock = vi.fn().mockResolvedValue(reply(207, nc("")));
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        service.changeCalendarShare("nextcloud/Work", "bob@example.com", "read"),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        field: "sharee",
        message: expect.stringContaining("principals/users/"),
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1].method).toBe("PROPFIND");
    });
  });
});
