import { CalendarError, ConnectionError, ErrorCode, ValidationError } from "@miguelarios/pim-core";
import { dispatchTool } from "@miguelarios/pim-core/mcp";
import type { ServerContext } from "@modelcontextprotocol/server";
import * as v from "valibot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { calendarListSchema, eventListSchema } from "../tools/calendarSchemas.js";
import { CALENDAR_TOOLS } from "../tools/calendarTools.js";

/** A context that picks `choice` on a delete_event span question. */
const chose = (choice: string) =>
  ({
    mcpReq: {
      inputResponses: { confirm_delete_event: { action: "accept", content: { choice } } },
    },
  }) as unknown as ServerContext;

/** A context that answers any confirmation prompt with "yes". */
const confirmed = (key: string) =>
  ({
    mcpReq: { inputResponses: { [key]: { action: "accept", content: { confirm: true } } } },
  }) as unknown as ServerContext;

const handleCalendarTool = (
  name: string,
  args: Record<string, unknown>,
  service: unknown,
  ctx?: ServerContext,
  // test-only loose typing over a heterogeneous result
) => dispatchTool(CALENDAR_TOOLS, name, args, service as any, ctx) as Promise<any>;

const mockService = {
  listCalendars: vi.fn(),
  // Every provider reachable unless a test says otherwise: delegates to the
  // listCalendars mock so the tests that stub that keep driving list_events.
  listReachableCalendars: vi.fn(async () => ({
    calendars: await mockService.listCalendars(),
    unavailable: [] as Array<{ provider: string; error: string }>,
  })),
  listEvents: vi.fn(),
  listEventsFull: vi.fn(),
  getEvent: vi.fn(),
  getEvents: vi.fn(),
  getEventWithMeta: vi.fn(),
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
  moveEvent: vi.fn(),
  findFreeSlots: vi.fn(),
  getFreeBusy: vi.fn(),
  fetchRawCalendarObject: vi.fn(),
  getAccountEmail: vi.fn(() => "user@example.com"),
};

describe("calendarTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("exports 13 tool definitions", () => {
    expect(CALENDAR_TOOLS).toHaveLength(13);
    const names = CALENDAR_TOOLS.map((t) => t.name);
    expect(names).toContain("list_calendars");
    expect(names).toContain("list_events");
    expect(names).toContain("get_today_events");
    expect(names).toContain("search_events");
    expect(names).toContain("get_event");
    expect(names).toContain("create_event");
    expect(names).toContain("update_event");
    expect(names).toContain("move_event");
    expect(names).toContain("delete_event");
    expect(names).toContain("create_events_batch");
    expect(names).toContain("import_ics");
    expect(names).toContain("find_free_slots");
    expect(names).toContain("get_free_busy");
  });

  it("read-only tools carry readOnlyHint; destructive tools carry destructiveHint", () => {
    const byName = Object.fromEntries(CALENDAR_TOOLS.map((t) => [t.name, t as any]));
    for (const name of [
      "list_calendars",
      "list_events",
      "get_today_events",
      "search_events",
      "get_event",
      "find_free_slots",
      "get_free_busy",
    ]) {
      expect(byName[name].annotations?.readOnlyHint, name).toBe(true);
    }
    expect(byName.delete_event.annotations?.destructiveHint).toBe(true);
    expect(byName.create_event.annotations?.readOnlyHint).toBe(false);
    expect(byName.create_event.annotations?.idempotentHint).toBe(false);
    expect(byName.move_event.annotations?.readOnlyHint).toBe(false);
    expect(byName.move_event.annotations?.destructiveHint).toBe(false);
  });

  it("every tool declares a title, an output schema and all four annotations", () => {
    for (const tool of CALENDAR_TOOLS) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.outputSchema, tool.name).toBeDefined();
      for (const hint of [
        "readOnlyHint",
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
      ] as const) {
        expect(typeof tool.annotations[hint], `${tool.name}.${hint}`).toBe("boolean");
      }
    }
  });

  it("uses tool names the spec allows", () => {
    for (const tool of CALENDAR_TOOLS) {
      expect(tool.name, tool.name).toMatch(/^[A-Za-z0-9_.-]{1,128}$/);
    }
  });

  it("create_event schema uses title not summary", () => {
    const tool = CALENDAR_TOOLS.find((t) => t.name === "create_event")!;
    const props = (tool.inputSchema as any).properties;
    expect(props.title).toBeDefined();
    expect(props.summary).toBeUndefined();
    expect(props.allDay).toBeDefined();
    expect((tool.inputSchema as any).required).toContain("title");
  });

  it("import_ics schema uses icsContent, not the pre-1.0 ics_content", () => {
    const tool = CALENDAR_TOOLS.find((t) => t.name === "import_ics")!;
    const props = (tool.inputSchema as any).properties;
    expect(props.icsContent).toBeDefined();
    expect(props.ics_content).toBeUndefined();
  });

  it("import_ics PUTs one object per UID and reports unique-UID count", async () => {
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

    mockService.createEvent.mockResolvedValue({ uid: "x" });
    mockService.getEvents.mockResolvedValue(new Map());

    const result = await handleCalendarTool(
      "import_ics",
      { calendar: "mailbox/PIM-Test", icsContent: MULTI },
      mockService as any,
    );

    expect(mockService.createEvent).toHaveBeenCalledTimes(2); // a-1 and b-2, not 1
    const payload = JSON.parse(result.content[0].text);
    expect(payload.imported).toBe(2); // unique UIDs, not 3 ParsedEvents
  });

  describe("import_ics with many events", () => {
    const icsOf = (uids: string[]) =>
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//test//EN",
        ...uids.flatMap((uid) => [
          "BEGIN:VEVENT",
          `UID:${uid}`,
          "DTSTAMP:20260301T000000Z",
          "DTSTART:20260302T150000Z",
          "DTEND:20260302T153000Z",
          `SUMMARY:${uid}`,
          "END:VEVENT",
        ]),
        "END:VCALENDAR",
      ].join("\r\n");
    const uids = Array.from({ length: 12 }, (_, i) => `u${i}`);

    /** Imports `uids`; writes to the `bad` ones fail. Reports what was sent, and when. */
    async function importing(bad: string[], unreadable: string[] = []) {
      const sent: string[] = [];
      const inFlightAtSend: number[] = [];
      let inFlight = 0;
      mockService.createEvent.mockImplementation(
        async (_cal: string, _ics: string, uid: string) => {
          sent.push(uid);
          inFlightAtSend.push(++inFlight);
          await new Promise((r) => setTimeout(r, 1));
          inFlight--;
          if (bad.includes(uid)) throw new Error(`refused ${uid}`);
        },
      );
      mockService.getEvents.mockImplementation(
        async (_cal: string, asked: string[]) =>
          new Map(
            asked
              .filter((uid) => !unreadable.includes(uid))
              .reverse()
              .map((uid) => [uid, { uid, title: `stored ${uid}` }]),
          ),
      );
      const result = await handleCalendarTool(
        "import_ics",
        { calendar: "prov/Cal", icsContent: icsOf(uids) },
        mockService,
      );
      return { sent, inFlightAtSend, payload: JSON.parse(result.content[0].text) };
    }

    it("writes one event at a time, each once, in the file's order", async () => {
      const { sent, inFlightAtSend } = await importing([]);
      expect(sent).toEqual(uids);
      // Overlapping writes can share a sync-token on Nextcloud, which hides events from other devices.
      expect(Math.max(...inFlightAtSend)).toBe(1);
    });

    it("reads everything back in one go and keeps the file's order", async () => {
      const { payload } = await importing([], ["u5"]);
      expect(mockService.getEvents).toHaveBeenCalledTimes(1);
      expect(payload).toEqual({
        imported: 12,
        events: uids.map((uid) => (uid === "u5" ? { uid } : { uid, title: `stored ${uid}` })),
      });
    });

    it("names exactly the events that were not written, in the file's order", async () => {
      const { sent, payload } = await importing(["u2", "u4", "u11"]);
      expect(sent).toEqual(uids); // a refused event is not sent again, nor stops the others
      expect(payload.failed).toEqual(
        ["u2", "u4", "u11"].map((uid) => ({ uid, message: `refused ${uid}` })),
      );
      expect(payload.imported).toBe(9);
      expect(payload.events.map((e: { uid: string }) => e.uid)).toEqual(
        uids.filter((uid) => !["u2", "u4", "u11"].includes(uid)),
      );
    });

    it("says that a write cut off by the connection may have been stored", async () => {
      mockService.createEvent
        .mockReset()
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new ConnectionError("fetch failed (ECONNRESET)"))
        .mockRejectedValueOnce(
          new CalendarError("412 Precondition failed", ErrorCode.WRITE_FAILED),
        );
      mockService.getEvents.mockResolvedValue(new Map());
      const result = await handleCalendarTool(
        "import_ics",
        { calendar: "prov/Cal", icsContent: icsOf(["a", "b", "c"]) },
        mockService,
      );
      const { failed } = JSON.parse(result.content[0].text);
      expect(failed[0].message).toMatch(/^fetch failed \(ECONNRESET\)\. .*may be stored/);
      expect(failed[1]).toEqual({ uid: "c", message: "412 Precondition failed" });
    });
  });

  it("import_ics reports content with no events as INVALID_ICS", async () => {
    const result = await handleCalendarTool(
      "import_ics",
      {
        calendar: "mailbox/PIM-Test",
        icsContent: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nEND:VCALENDAR",
      },
      mockService as any,
    );

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error).toBe("INVALID_ICS");
    expect(mockService.createEvent).not.toHaveBeenCalled();
  });

  it("find_free_slots schema has new params", () => {
    const tool = CALENDAR_TOOLS.find((t) => t.name === "find_free_slots")!;
    const props = (tool.inputSchema as any).properties;
    expect(props.preferredStart).toBeDefined();
    expect(props.preferredEnd).toBeDefined();
    expect(props.excludeCalendars).toBeDefined();
    expect(props.includeAllDayAsBusy).toBeDefined();
    expect(props.ignoreTentative).toBeDefined();
    // calendars is optional
    expect((tool.inputSchema as any).required).not.toContain("calendars");
  });

  it("the three read tools expose a `calendars` array alongside `calendar` (#49)", () => {
    for (const name of ["list_events", "get_today_events", "search_events"]) {
      const tool = CALENDAR_TOOLS.find((t) => t.name === name)!;
      const props = (tool.inputSchema as any).properties;
      expect(props.calendar?.type, name).toBe("string");
      expect(props.calendars?.type, name).toBe("array");
      expect(props.calendars.items.type, name).toBe("string");
      expect((tool.inputSchema as any).required ?? [], name).not.toContain("calendars");
    }
  });

  it("list_events schema has detailLevel and optional calendar", () => {
    const tool = CALENDAR_TOOLS.find((t) => t.name === "list_events")!;
    const props = (tool.inputSchema as any).properties;
    expect(props.detailLevel).toBeDefined();
    expect((tool.inputSchema as any).required).toEqual(["start", "end"]);
  });

  it("create_event schema includes alarms and categories params", () => {
    const tool = CALENDAR_TOOLS.find((t) => t.name === "create_event")!;
    const props = (tool.inputSchema as any).properties;
    expect(props.alarms).toBeDefined();
    expect(props.categories).toBeDefined();
  });

  it("update_event schema includes alarms and categories params", () => {
    const tool = CALENDAR_TOOLS.find((t) => t.name === "update_event")!;
    const props = (tool.inputSchema as any).properties;
    expect(props.alarms).toBeDefined();
    expect(props.categories).toBeDefined();
  });

  it("create_events_batch schema includes alarms and categories in event items", () => {
    const tool = CALENDAR_TOOLS.find((t) => t.name === "create_events_batch")!;
    const eventProps = (tool.inputSchema as any).properties.events.items.properties;
    expect(eventProps.alarms).toBeDefined();
    expect(eventProps.categories).toBeDefined();
  });

  describe("handleCalendarTool", () => {
    it("list_calendars wraps in { calendars } envelope", async () => {
      mockService.listCalendars.mockResolvedValue([
        {
          calendarId: "mailbox/Work",
          displayName: "Work",
          color: null,
          source: "mailbox",
          readOnly: false,
        },
      ]);

      const result = await handleCalendarTool("list_calendars", {}, mockService as any);
      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.calendars).toHaveLength(1);
      expect(parsed.calendars[0].calendarId).toBe("mailbox/Work");
    });

    it("list_events wraps in { events } envelope", async () => {
      mockService.listEvents.mockResolvedValue([
        { uid: "evt-1", calendarId: "mailbox/Work", title: "Meeting" },
      ]);

      const result = await handleCalendarTool(
        "list_events",
        { calendar: "mailbox/Work", start: "2026-03-10T00:00:00Z", end: "2026-03-10T23:59:59Z" },
        mockService as any,
      );

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.events).toHaveLength(1);
      expect(parsed.events[0].title).toBe("Meeting");
    });

    it("move_event passes the fetched meta through and returns the moved event", async () => {
      mockService.getEventWithMeta.mockResolvedValue({
        event: { uid: "evt-1", title: "Meeting" },
        meta: { url: "https://dav.example.com/cal/work/evt-1.ics", etag: '"e1"' },
      });
      mockService.moveEvent.mockResolvedValue({
        uid: "evt-1",
        calendarId: "mailbox/Personal",
        title: "Meeting",
      });

      const result = await handleCalendarTool(
        "move_event",
        { calendar: "mailbox/Work", uid: "evt-1", targetCalendar: "mailbox/Personal" },
        mockService as any,
      );

      expect(result.isError).toBeUndefined();
      expect(mockService.moveEvent).toHaveBeenCalledWith(
        "mailbox/Work",
        "evt-1",
        "mailbox/Personal",
        {
          url: "https://dav.example.com/cal/work/evt-1.ics",
          etag: '"e1"',
        },
      );
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.event.calendarId).toBe("mailbox/Personal");
    });

    it("get_event forwards occurrenceDate to the service (#39)", async () => {
      mockService.getEvent.mockResolvedValueOnce({ uid: "standup" });
      await handleCalendarTool(
        "get_event",
        { calendar: "prov/Cal", uid: "standup", occurrenceDate: "2026-03-09T15:00:00Z" },
        mockService as any,
      );
      expect(mockService.getEvent).toHaveBeenCalledWith(
        "prov/Cal",
        "standup",
        "2026-03-09T15:00:00Z",
      );
    });

    it("get_event reports a validation failure as VALIDATION_FAILED (#39)", async () => {
      mockService.getEvent.mockRejectedValueOnce(new ValidationError("not recurring"));
      const result = await handleCalendarTool(
        "get_event",
        { calendar: "prov/Cal", uid: "one-off", occurrenceDate: "2026-03-09T15:00:00Z" },
        mockService as any,
      );
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).error).toBe("VALIDATION_FAILED");
    });

    it("get_event wraps in { event } envelope", async () => {
      mockService.getEvent.mockResolvedValue({ uid: "evt-1", title: "Meeting" });

      const result = await handleCalendarTool(
        "get_event",
        { calendar: "mailbox/Work", uid: "evt-1" },
        mockService as any,
      );

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.event.uid).toBe("evt-1");
    });

    it("create_event uses title param and wraps in { event } envelope", async () => {
      mockService.createEvent.mockResolvedValue({ uid: "new-1", title: "New Event" });

      const result = await handleCalendarTool(
        "create_event",
        {
          calendar: "mailbox/Work",
          title: "New Event",
          start: "2026-03-10T14:00:00Z",
          end: "2026-03-10T15:00:00Z",
        },
        mockService as any,
      );

      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.event.uid).toBe("new-1");
    });

    it("delete_event returns { deleted, uid } envelope once confirmed", async () => {
      mockService.deleteEvent.mockResolvedValue(undefined);

      const result = await handleCalendarTool(
        "delete_event",
        { calendar: "mailbox/Work", uid: "evt-1" },
        mockService as any,
        confirmed("confirm_delete_event"),
      );

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.deleted).toBe(true);
      expect(parsed.uid).toBe("evt-1");
    });

    it("delete_event span=all asks for confirmation before touching the server", async () => {
      mockService.deleteEvent.mockResolvedValue(undefined);

      const result = await handleCalendarTool(
        "delete_event",
        { calendar: "mailbox/Work", uid: "evt-1", span: "all" },
        mockService as any,
      );

      expect(result.resultType).toBe("input_required");
      expect(result.inputRequests.confirm_delete_event).toBeDefined();
      expect(mockService.deleteEvent).not.toHaveBeenCalled();
    });

    it("delete_event names the event by title, not UID, and labels the answer (#198)", async () => {
      mockService.getEventWithMeta.mockResolvedValue({
        event: {
          uid: "2goa17124q10ibl5ohsb73hve7@google.com",
          title: "Kathy / Miguel monthly chisme",
          start: "2026-03-20T16:00:00.000Z",
          end: "2026-03-20T16:30:00.000Z",
          allDay: false,
          isRecurring: true,
          recurrenceRule: "FREQ=MONTHLY;BYDAY=3FR",
          organizer: { name: "Kathy", email: "kathy@example.com" },
          attendees: [
            { name: null, email: "user@example.com", status: null, role: null, type: "INDIVIDUAL" },
          ],
        },
        meta: { url: "/cal/chisme.ics", etag: '"c1"' },
      });

      const result = await handleCalendarTool(
        "delete_event",
        { calendar: "mailbox/Calendar", uid: "2goa17124q10ibl5ohsb73hve7@google.com" },
        mockService as any,
      );

      const { message, requestedSchema } = result.inputRequests.confirm_delete_event.params;
      expect(message).toMatch(
        /^Delete the whole series "Kathy \/ Miguel monthly chisme" \(repeats monthly, .*organized by Kathy\) from Calendar\?/,
      );
      expect(message).not.toContain("google.com");
      expect(message).not.toContain("mailbox/");
      expect(message).toContain(
        "This is Kathy's invitation: whatever you remove, Kathy is usually told you declined it, and restoring it later does not take that back.",
      );
      expect(requestedSchema.properties.confirm).toEqual({
        type: "boolean",
        title: "Decline and remove the series?",
      });
      expect(mockService.deleteEvent).not.toHaveBeenCalled();
    });

    it("delete_event span=all deletes the object it described, once confirmed", async () => {
      mockService.getEventWithMeta.mockResolvedValue({
        event: {
          uid: "evt-1",
          title: "Dentist",
          start: "2026-03-20T16:00:00.000Z",
          end: "2026-03-20T17:00:00.000Z",
          allDay: false,
          isRecurring: false,
          organizer: null,
        },
        meta: { url: "/cal/evt-1.ics", etag: '"e1"' },
      });
      mockService.deleteEvent.mockResolvedValue(undefined);

      await handleCalendarTool(
        "delete_event",
        { calendar: "mailbox/Work", uid: "evt-1" },
        mockService as any,
        confirmed("confirm_delete_event"),
      );

      expect(mockService.deleteEvent).toHaveBeenCalledWith("mailbox/Work", "evt-1", {
        url: "/cal/evt-1.ics",
        etag: '"e1"',
      });
    });

    it("delete_event reports a missing event instead of asking about it", async () => {
      mockService.getEventWithMeta.mockRejectedValue(new Error('Event "nope" not found'));

      const result = await handleCalendarTool(
        "delete_event",
        { calendar: "mailbox/Work", uid: "nope" },
        mockService as any,
      );

      expect(result.resultType).toBeUndefined();
      expect(result.isError).toBe(true);
      mockService.getEventWithMeta.mockReset();
    });

    it("delete_event span=this on a NON-recurring event still asks for confirmation", async () => {
      // There is no occurrence to exclude, so this is a full irreversible
      // delete — the narrower-sounding span must not bypass the gate.
      mockService.getEventWithMeta.mockResolvedValue({
        event: { uid: "evt-1", isRecurring: false, allDay: false },
        meta: { url: "u", etag: "e" },
      });
      mockService.deleteEvent.mockResolvedValue(undefined);

      const result = await handleCalendarTool(
        "delete_event",
        { calendar: "mailbox/Work", uid: "evt-1", span: "this" },
        mockService as any,
      );

      expect(result.resultType).toBe("input_required");
      expect(result.inputRequests.confirm_delete_event).toBeDefined();
      expect(mockService.deleteEvent).not.toHaveBeenCalled();
    });

    it("delete_event span=this on a NON-recurring event deletes once confirmed", async () => {
      mockService.getEventWithMeta.mockResolvedValue({
        event: { uid: "evt-1", isRecurring: false, allDay: false },
        meta: { url: "u", etag: "e" },
      });
      mockService.deleteEvent.mockResolvedValue(undefined);

      const result = await handleCalendarTool(
        "delete_event",
        { calendar: "mailbox/Work", uid: "evt-1", span: "this" },
        mockService as any,
        confirmed("confirm_delete_event"),
      );

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.deleted).toBe(true);
      expect(mockService.deleteEvent).toHaveBeenCalled();
    });

    it("returns structured error for unknown tool", async () => {
      const result = await handleCalendarTool("unknown_tool", {}, mockService as any);
      expect(result.isError).toBe(true);
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.error).toBeDefined();
      expect(parsed.message).toBeDefined();
    });

    it("returns structured error with error code on service failure", async () => {
      mockService.listCalendars.mockRejectedValue(
        Object.assign(new Error("Connection failed"), { code: "ECONNREFUSED" }),
      );

      const result = await handleCalendarTool("list_calendars", {}, mockService as any);
      expect(result.isError).toBe(true);
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.error).toBe("CONNECTION_FAILED");
      expect(parsed.retryable).toBe(true);
      expect(parsed.message).toContain("Connection failed");
    });

    it("update_event schema has occurrenceDate and a span enum including future (#38)", () => {
      const tool = CALENDAR_TOOLS.find((t) => t.name === "update_event")!;
      const props = (tool.inputSchema as any).properties;
      expect(props.occurrenceDate).toBeDefined();
      expect(props.span.enum).toEqual(["this", "all", "future"]);
    });

    it("delete_event schema has occurrenceDate and a span enum including future (#41)", () => {
      const tool = CALENDAR_TOOLS.find((t) => t.name === "delete_event")!;
      const props = (tool.inputSchema as any).properties;
      expect(props.occurrenceDate).toBeDefined();
      expect(props.span.enum).toEqual(["this", "all", "future"]);
    });

    it("update_event succeeds with span this on non-recurring event", async () => {
      mockService.getEventWithMeta.mockResolvedValue({
        event: {
          uid: "evt-1",
          title: "Meeting",
          isRecurring: false,
          recurrenceRule: null,
          start: "2026-03-10T14:00:00Z",
          end: "2026-03-10T15:00:00Z",
          allDay: false,
          location: null,
          description: null,
          attendees: [],
        },
        meta: { url: "/cal/evt-1.ics", etag: '"e1"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValue({
        data: [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "BEGIN:VEVENT",
          "UID:evt-1",
          "DTSTAMP:20260301T000000Z",
          "DTSTART:20260310T140000Z",
          "DTEND:20260310T150000Z",
          "SUMMARY:Meeting",
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n"),
        url: "/cal/evt-1.ics",
        etag: '"e1"',
      });
      mockService.updateEvent.mockResolvedValue({
        uid: "evt-1",
        title: "Updated Meeting",
        isRecurring: false,
      });

      const result = await handleCalendarTool(
        "update_event",
        { calendar: "mailbox/Work", uid: "evt-1", title: "Updated Meeting" },
        mockService as any,
      );

      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.event.title).toBe("Updated Meeting");
    });

    it("create_event passes alarms and categories to generateEventIcs", async () => {
      mockService.createEvent.mockResolvedValue({
        uid: "new-1",
        title: "Event with Alarm",
        alarms: [{ type: "relative", trigger: -900, triggerHuman: "15 minutes before" }],
        categories: ["Work"],
      });

      const result = await handleCalendarTool(
        "create_event",
        {
          calendar: "mailbox/Work",
          title: "Event with Alarm",
          start: "2026-03-10T14:00:00Z",
          end: "2026-03-10T15:00:00Z",
          alarms: [{ type: "relative", trigger: -900 }],
          categories: ["Work"],
        },
        mockService as any,
      );

      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.event.alarms).toHaveLength(1);
      expect(parsed.event.categories).toEqual(["Work"]);
    });

    it("update_event preserves existing alarms when not provided", async () => {
      mockService.getEventWithMeta.mockResolvedValue({
        event: {
          uid: "evt-1",
          title: "Meeting",
          isRecurring: false,
          recurrenceRule: null,
          start: "2026-03-10T14:00:00Z",
          end: "2026-03-10T15:00:00Z",
          allDay: false,
          location: null,
          description: null,
          attendees: [],
          alarms: [{ type: "relative", trigger: -900, triggerHuman: "15 minutes before" }],
          categories: ["Meeting"],
        },
        meta: { url: "/cal/evt-1.ics", etag: '"e1"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValue({
        data: [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "BEGIN:VEVENT",
          "UID:evt-1",
          "DTSTAMP:20260301T000000Z",
          "DTSTART:20260310T140000Z",
          "DTEND:20260310T150000Z",
          "SUMMARY:Meeting",
          "CATEGORIES:Meeting",
          "BEGIN:VALARM",
          "ACTION:DISPLAY",
          "DESCRIPTION:Reminder",
          "TRIGGER:-PT15M",
          "END:VALARM",
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n"),
        url: "/cal/evt-1.ics",
        etag: '"e1"',
      });
      mockService.updateEvent.mockResolvedValue({
        uid: "evt-1",
        title: "Updated Meeting",
        alarms: [{ type: "relative", trigger: -900, triggerHuman: "15 minutes before" }],
        categories: ["Meeting"],
      });

      const result = await handleCalendarTool(
        "update_event",
        { calendar: "mailbox/Work", uid: "evt-1", title: "Updated Meeting" },
        mockService as any,
      );

      expect(result.isError).toBeUndefined();
    });

    it("list_calendars handler passes through readOnly field", async () => {
      mockService.listCalendars.mockResolvedValue([
        {
          calendarId: "mailbox/Work",
          displayName: "Work",
          color: null,
          source: "mailbox",
          readOnly: false,
        },
        {
          calendarId: "mailbox/Holidays",
          displayName: "Holidays",
          color: null,
          source: "mailbox",
          readOnly: true,
        },
      ]);

      const result = await handleCalendarTool("list_calendars", {}, mockService as any);
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.calendars[0].readOnly).toBe(false);
      expect(parsed.calendars[1].readOnly).toBe(true);
    });

    it("get_free_busy passes the calendars and options through and wraps the result (#48)", async () => {
      vi.stubEnv("TZ", "UTC");
      mockService.getFreeBusy.mockResolvedValueOnce({
        busy: [
          { start: "2026-03-10T09:00:00.000Z", end: "2026-03-10T10:00:00.000Z", type: "busy" },
        ],
        sources: { "prov/A": "server" },
      });
      const result = await handleCalendarTool(
        "get_free_busy",
        {
          calendars: ["prov/A"],
          start: "2026-03-10T08:00:00Z",
          end: "2026-03-10T17:00:00Z",
          ignoreTentative: true,
        },
        mockService as any,
      );
      expect(result.isError).toBeFalsy();
      expect(mockService.listCalendars).not.toHaveBeenCalled();
      expect(mockService.getFreeBusy).toHaveBeenCalledWith(
        ["prov/A"],
        "2026-03-10T08:00:00Z",
        "2026-03-10T17:00:00Z",
        { includeAllDayAsBusy: false, ignoreTentative: true },
      );
      // Rendered in TZ, like every other time cal-mcp returns.
      expect(JSON.parse(result.content[0].text)).toEqual({
        start: "2026-03-10T08:00:00+00:00",
        end: "2026-03-10T17:00:00+00:00",
        busy: [
          { start: "2026-03-10T09:00:00+00:00", end: "2026-03-10T10:00:00+00:00", type: "busy" },
        ],
        count: 1,
        sources: { "prov/A": "server" },
      });
    });

    it("get_free_busy defaults to every calendar and rejects an inverted range (#48)", async () => {
      mockService.listCalendars.mockResolvedValueOnce([
        { calendarId: "prov/A" },
        { calendarId: "prov/B" },
      ]);
      mockService.getFreeBusy.mockResolvedValueOnce({ busy: [], sources: {} });
      await handleCalendarTool(
        "get_free_busy",
        { start: "2026-03-10T08:00:00Z", end: "2026-03-10T17:00:00Z" },
        mockService as any,
      );
      expect(mockService.getFreeBusy.mock.calls[0][0]).toEqual(["prov/A", "prov/B"]);

      const bad = await handleCalendarTool(
        "get_free_busy",
        { start: "2026-03-10T17:00:00Z", end: "2026-03-10T08:00:00Z" },
        mockService as any,
      );
      expect(bad.isError).toBe(true);
      expect(JSON.parse(bad.content[0].text).error).toBe("VALIDATION_FAILED");
    });

    it("find_free_slots wraps in { slots, count } envelope", async () => {
      mockService.listCalendars.mockResolvedValue([{ calendarId: "mailbox/Work" }]);
      mockService.findFreeSlots.mockResolvedValue([
        { start: "2026-03-10T10:00:00Z", end: "2026-03-10T12:00:00Z", duration: 120 },
      ]);

      const result = await handleCalendarTool(
        "find_free_slots",
        { start: "2026-03-10T08:00:00Z", end: "2026-03-10T17:00:00Z", duration: 30 },
        mockService as any,
      );

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.slots).toHaveLength(1);
      expect(parsed.count).toBe(1);
    });

    const fullEventFixture = (overrides: Record<string, unknown> = {}) => ({
      uid: "weekly",
      calendarId: "prov/Cal",
      title: "Standup",
      start: "2026-03-05T10:00:00Z",
      end: "2026-03-05T11:00:00Z",
      allDay: false,
      timeZone: "UTC",
      isRecurring: true,
      occurrenceDate: "2026-03-05T10:00:00Z",
      location: null,
      description: "Weekly standup meeting",
      attendees: [],
      alarms: [],
      categories: [],
      geo: null,
      organizer: null,
      status: null,
      availability: null,
      url: null,
      created: null,
      lastModified: null,
      recurrenceRule: "FREQ=WEEKLY;COUNT=52",
      ...overrides,
    });

    it("list_events detailLevel=full fetches full events in one call (no per-event getEvent)", async () => {
      vi.stubEnv("TZ", "UTC");
      mockService.listEventsFull.mockResolvedValueOnce([fullEventFixture()]);

      const result = await handleCalendarTool(
        "list_events",
        { start: "2026-03-01", end: "2026-03-31", calendar: "prov/Cal", detailLevel: "full" },
        mockService as any,
      );

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.events[0].occurrenceDate).toBe("2026-03-05T10:00:00+00:00");
      expect(parsed.events[0].start).toBe("2026-03-05T10:00:00+00:00");
      expect(parsed.events[0].end).toBe("2026-03-05T11:00:00+00:00");
      expect(parsed.events[0].description).toBe("Weekly standup meeting");
      expect(mockService.getEvent).not.toHaveBeenCalled();
      expect(mockService.listEventsFull).toHaveBeenCalledTimes(1);
    });

    it("list_events detailLevel=full across all calendars fetches in parallel", async () => {
      mockService.listCalendars.mockResolvedValueOnce([
        { calendarId: "prov/A" },
        { calendarId: "prov/B" },
      ]);
      mockService.listEventsFull
        .mockResolvedValueOnce([fullEventFixture({ uid: "a", calendarId: "prov/A" })])
        .mockResolvedValueOnce([fullEventFixture({ uid: "b", calendarId: "prov/B" })]);

      const result = await handleCalendarTool(
        "list_events",
        { start: "2026-03-01", end: "2026-03-31", detailLevel: "full" },
        mockService as any,
      );

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.events.map((e: { uid: string }) => e.uid).sort()).toEqual(["a", "b"]);
      expect(mockService.listEventsFull).toHaveBeenCalledTimes(2);
      expect(mockService.listEvents).not.toHaveBeenCalled();
      expect(mockService.getEvent).not.toHaveBeenCalled();
    });

    it("list_events with `calendars` queries exactly those, without listing calendars (#49)", async () => {
      mockService.listEvents
        .mockResolvedValueOnce([{ uid: "a", calendarId: "prov/A" }])
        .mockResolvedValueOnce([{ uid: "b", calendarId: "prov/B" }]);

      const result = await handleCalendarTool(
        "list_events",
        { start: "2026-03-01", end: "2026-03-31", calendars: ["prov/A", "prov/B"] },
        mockService as any,
      );

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.events.map((e: { uid: string }) => e.uid).sort()).toEqual(["a", "b"]);
      expect(mockService.listCalendars).not.toHaveBeenCalled();
      expect(mockService.listEvents.mock.calls.map((c) => c[0])).toEqual(["prov/A", "prov/B"]);
    });

    it("list_events unions `calendar` and `calendars`, deduplicated (#49)", async () => {
      mockService.listEvents.mockResolvedValue([]);

      await handleCalendarTool(
        "list_events",
        {
          start: "2026-03-01",
          end: "2026-03-31",
          calendar: "prov/A",
          calendars: ["prov/A", "prov/B"],
        },
        mockService as any,
      );

      expect(mockService.listEvents.mock.calls.map((c) => c[0]).sort()).toEqual([
        "prov/A",
        "prov/B",
      ]);
    });

    it("list_events with an empty `calendars` falls back to every calendar (#49)", async () => {
      vi.stubEnv("TZ", "UTC");
      mockService.listCalendars.mockResolvedValueOnce([{ calendarId: "prov/Only" }]);
      mockService.listEvents.mockResolvedValue([]);

      await handleCalendarTool(
        "list_events",
        { start: "2026-03-01", end: "2026-03-31", calendars: [] },
        mockService as any,
      );

      expect(mockService.listCalendars).toHaveBeenCalledTimes(1);
      // Date-only bounds are midnight in TZ (UTC here).
      expect(mockService.listEvents).toHaveBeenCalledWith(
        "prov/Only",
        "2026-03-01T00:00:00.000Z",
        "2026-03-31T00:00:00.000Z",
      );
    });

    it("list_events reports an unknown calendar in `calendars` as CALENDAR_NOT_FOUND (#49)", async () => {
      mockService.listEvents.mockRejectedValueOnce(
        new CalendarError(
          'Calendar "Nope" not found on provider "prov"',
          ErrorCode.CALENDAR_NOT_FOUND,
        ),
      );

      const result = await handleCalendarTool(
        "list_events",
        { start: "2026-03-01", end: "2026-03-31", calendars: ["prov/Nope"] },
        mockService as any,
      );

      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).error).toBe("CALENDAR_NOT_FOUND");
    });

    it("get_today_events and search_events honour `calendars` (#49)", async () => {
      mockService.listEvents.mockResolvedValue([]);
      await handleCalendarTool(
        "get_today_events",
        { calendars: ["prov/A", "prov/B"] },
        mockService as any,
      );
      expect(mockService.listCalendars).not.toHaveBeenCalled();
      expect(mockService.listEvents.mock.calls.map((c) => c[0])).toEqual(["prov/A", "prov/B"]);

      vi.clearAllMocks();
      mockService.listEvents.mockResolvedValue([]);
      await handleCalendarTool(
        "search_events",
        { query: "x", calendars: ["prov/B"] },
        mockService as any,
      );
      expect(mockService.listCalendars).not.toHaveBeenCalled();
      expect(mockService.listEvents.mock.calls.map((c) => c[0])).toEqual(["prov/B"]);
    });

    it("get_today_events detailLevel=full uses listEventsFull", async () => {
      vi.stubEnv("TZ", "UTC");
      mockService.listCalendars.mockResolvedValueOnce([{ calendarId: "prov/Cal" }]);
      mockService.listEventsFull.mockResolvedValueOnce([
        fullEventFixture({
          uid: "daily",
          start: "2026-03-28T09:00:00Z",
          end: "2026-03-28T09:30:00Z",
          occurrenceDate: "2026-03-28T09:00:00Z",
          description: "Daily standup",
        }),
      ]);

      const result = await handleCalendarTool(
        "get_today_events",
        { detailLevel: "full" },
        mockService as any,
      );

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.events[0].occurrenceDate).toBe("2026-03-28T09:00:00+00:00");
      expect(parsed.events[0].description).toBe("Daily standup");
      expect(mockService.getEvent).not.toHaveBeenCalled();
    });

    it("get_today_events computes day bounds in TZ", async () => {
      vi.stubEnv("TZ", "America/Chicago");
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-07-10T03:00:00Z")); // still July 9 in Chicago
      mockService.listCalendars.mockResolvedValueOnce([{ calendarId: "prov/Cal" }]);
      mockService.listEvents.mockResolvedValueOnce([]);

      await handleCalendarTool("get_today_events", {}, mockService as any);

      const [, start, end] = mockService.listEvents.mock.calls[0];
      expect(start).toBe("2026-07-09T05:00:00.000Z"); // Chicago midnight (CDT)
      expect(end).toBe("2026-07-10T05:00:00.000Z"); // next midnight, exclusive
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    it("search_events detailLevel=full filters against description from full events", async () => {
      mockService.listCalendars.mockResolvedValueOnce([{ calendarId: "prov/Cal" }]);
      mockService.listEventsFull.mockResolvedValueOnce([
        fullEventFixture({ title: "Standup", description: "Weekly standup meeting" }),
        fullEventFixture({ uid: "other", title: "Other", description: "Unrelated" }),
      ]);

      const result = await handleCalendarTool(
        "search_events",
        { query: "standup", detailLevel: "full" },
        mockService as any,
      );

      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.events).toHaveLength(1);
      expect(parsed.events[0].uid).toBe("weekly");
      expect(parsed.events[0].description).toBe("Weekly standup meeting");
      expect(mockService.getEvent).not.toHaveBeenCalled();
    });
  });

  describe("update_event span=this on recurring event", () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("answers span=this on an all-day series with dates, not the previous evening", async () => {
      vi.stubEnv("TZ", "America/Chicago");
      const masterIcs = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:daily",
        "DTSTART;VALUE=DATE:20261116",
        "DTEND;VALUE=DATE:20261117",
        "RRULE:FREQ=DAILY;COUNT=3",
        "SUMMARY:Trip",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");
      mockService.getEventWithMeta.mockResolvedValueOnce({
        event: {
          uid: "daily",
          calendarId: "prov/Cal",
          title: "Trip",
          isRecurring: true,
          start: "2026-11-16T00:00:00.000Z",
          end: "2026-11-17T00:00:00.000Z",
          allDay: true,
          timeZone: null,
          location: null,
          status: null,
          occurrenceDate: null,
          recurrenceRule: "FREQ=DAILY;COUNT=3",
          description: null,
          attendees: [],
          alarms: [],
          categories: [],
          geo: null,
          organizer: null,
          availability: null,
          url: null,
          created: null,
          lastModified: null,
        },
        meta: { url: "/cal/daily.ics", etag: '"e"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValueOnce({
        data: masterIcs,
        url: "/cal/daily.ics",
        etag: '"e"',
      });
      mockService.updateEvent.mockResolvedValueOnce({});

      // The date-form occurrenceDate list_events now returns for this series.
      const result = await handleCalendarTool(
        "update_event",
        {
          calendar: "prov/Cal",
          uid: "daily",
          occurrenceDate: "2026-11-17",
          span: "this",
          title: "Moved",
        },
        mockService as any,
      );

      expect(result.isError).toBeFalsy();
      const { event } = result.structuredContent;
      expect([event.start, event.end, event.occurrenceDate, event.timeZone]).toEqual([
        "2026-11-17",
        "2026-11-18",
        "2026-11-17",
        null,
      ]);
      expect(mockService.updateEvent.mock.calls[0][2]).toContain(
        "RECURRENCE-ID;VALUE=DATE:20261117",
      );
    });

    it("creates exception VEVENT when span=this on recurring event", async () => {
      const masterIcs = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:weekly",
        "DTSTART:20260101T100000Z",
        "DTEND:20260101T110000Z",
        "RRULE:FREQ=WEEKLY;COUNT=52",
        "SUMMARY:Standup",
        "LOCATION:Room A",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");

      mockService.getEventWithMeta.mockResolvedValueOnce({
        event: {
          uid: "weekly",
          title: "Standup",
          isRecurring: true,
          start: "2026-01-01T10:00:00.000Z",
          end: "2026-01-01T11:00:00.000Z",
          allDay: false,
          location: "Room A",
          recurrenceRule: "FREQ=WEEKLY;COUNT=52",
          description: null,
          attendees: [],
          alarms: [],
          categories: [],
          geo: null,
          organizer: null,
          status: null,
          availability: null,
          url: null,
          created: null,
          lastModified: null,
          calendarId: "prov/Cal",
          occurrenceDate: null,
        },
        meta: { url: "/cal/weekly.ics", etag: '"etag-1"' },
      });

      mockService.fetchRawCalendarObject.mockResolvedValueOnce({
        data: masterIcs,
        url: "/cal/weekly.ics",
        etag: '"etag-1"',
      });

      mockService.updateEvent.mockResolvedValueOnce({});

      const result = await handleCalendarTool(
        "update_event",
        {
          calendar: "prov/Cal",
          uid: "weekly",
          title: "Renamed Standup",
          span: "this",
          occurrenceDate: "2026-03-05T10:00:00.000Z",
        },
        mockService as any,
      );

      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.event.title).toBe("Renamed Standup");

      // Verify updateEvent was called with combined ICS containing RECURRENCE-ID
      expect(mockService.updateEvent).toHaveBeenCalledWith(
        "prov/Cal",
        "weekly",
        expect.stringContaining("RECURRENCE-ID"),
        expect.objectContaining({ url: "/cal/weekly.ics" }),
      );
    });

    it("returns error when span=this + recurring + no occurrenceDate", async () => {
      mockService.getEventWithMeta.mockResolvedValueOnce({
        event: { uid: "weekly", isRecurring: true, allDay: false, occurrenceDate: null },
        meta: { url: "/cal/weekly.ics", etag: '"etag-1"' },
      });

      const result = await handleCalendarTool(
        "update_event",
        { calendar: "prov/Cal", uid: "weekly", title: "New Title", span: "this" },
        mockService as any,
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("occurrenceDate");
    });
  });

  describe("delete_event span=this on recurring event", () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("adds EXDATE when span=this on recurring event", async () => {
      const masterIcs = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:weekly",
        "DTSTART:20260101T100000Z",
        "DTEND:20260101T110000Z",
        "RRULE:FREQ=WEEKLY;COUNT=52",
        "SUMMARY:Standup",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");

      mockService.getEventWithMeta.mockResolvedValueOnce({
        event: { uid: "weekly", isRecurring: true, allDay: false, occurrenceDate: null },
        meta: { url: "/cal/weekly.ics", etag: '"etag-1"' },
      });

      mockService.fetchRawCalendarObject.mockResolvedValueOnce({
        data: masterIcs,
        url: "/cal/weekly.ics",
        etag: '"etag-1"',
      });

      mockService.updateEvent.mockResolvedValueOnce({});

      const result = await handleCalendarTool(
        "delete_event",
        {
          calendar: "prov/Cal",
          uid: "weekly",
          span: "this",
          occurrenceDate: "2026-03-05T10:00:00.000Z",
        },
        mockService as any,
      );

      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.deleted).toBe(true);

      // Verify updateEvent was called with ICS containing EXDATE
      expect(mockService.updateEvent).toHaveBeenCalledWith(
        "prov/Cal",
        "weekly",
        expect.stringContaining("EXDATE"),
        expect.objectContaining({ url: "/cal/weekly.ics" }),
      );
    });

    it("returns error when span=this + recurring + no occurrenceDate", async () => {
      mockService.getEventWithMeta.mockResolvedValueOnce({
        event: { uid: "weekly", isRecurring: true, allDay: false, occurrenceDate: null },
        meta: { url: "/cal/weekly.ics", etag: '"etag-1"' },
      });

      const result = await handleCalendarTool(
        "delete_event",
        { calendar: "prov/Cal", uid: "weekly", span: "this" },
        mockService as any,
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("occurrenceDate");
    });

    it("removes existing exception VEVENT when deleting occurrence", async () => {
      const icsWithException = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:weekly",
        "DTSTART:20260101T100000Z",
        "DTEND:20260101T110000Z",
        "RRULE:FREQ=WEEKLY;COUNT=52",
        "SUMMARY:Standup",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:weekly",
        "RECURRENCE-ID:20260305T100000Z",
        "DTSTART:20260305T140000Z",
        "DTEND:20260305T150000Z",
        "SUMMARY:Rescheduled",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");

      mockService.getEventWithMeta.mockResolvedValueOnce({
        event: { uid: "weekly", isRecurring: true, allDay: false, occurrenceDate: null },
        meta: { url: "/cal/weekly.ics", etag: '"etag-1"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValueOnce({
        data: icsWithException,
        url: "/cal/weekly.ics",
        etag: '"etag-1"',
      });
      mockService.updateEvent.mockResolvedValueOnce({});

      await handleCalendarTool(
        "delete_event",
        {
          calendar: "prov/Cal",
          uid: "weekly",
          span: "this",
          occurrenceDate: "2026-03-05T10:00:00.000Z",
        },
        mockService as any,
      );

      const icsArg = mockService.updateEvent.mock.calls[0][2];
      expect(icsArg).toContain("EXDATE");
      expect(icsArg).not.toContain("RECURRENCE-ID");
    });
  });

  describe("update_event and cancelled occurrences (#40)", () => {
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
      "RRULE:FREQ=DAILY;COUNT=10",
      "EXDATE:20260304T150000Z,20260305T150000Z",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:standup",
      "RECURRENCE-ID:20260306T150000Z",
      "DTSTAMP:20260301T000000Z",
      "DTSTART:20260306T160000Z",
      "DTEND:20260306T163000Z",
      "SUMMARY:Standup moved",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const EXISTING = {
      uid: "standup",
      calendarId: "prov/Cal",
      title: "Standup",
      start: "2026-03-02T15:00:00.000Z",
      end: "2026-03-02T15:30:00.000Z",
      allDay: false,
      isRecurring: true,
      location: null,
      description: null,
      attendees: [],
      alarms: [],
      categories: [],
      organizer: null,
    };

    beforeEach(() => {
      vi.clearAllMocks();
      mockService.getEventWithMeta.mockResolvedValue({
        event: EXISTING,
        meta: { url: "/cal/standup.ics", etag: '"s1"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValue({
        data: SERIES,
        url: "/cal/standup.ics",
        etag: '"s1"',
      });
      mockService.updateEvent.mockResolvedValue({});
    });

    it("span=this on a cancelled occurrence brings it back, dropping only its EXDATE", async () => {
      const result = await handleCalendarTool(
        "update_event",
        {
          calendar: "prov/Cal",
          uid: "standup",
          span: "this",
          occurrenceDate: "2026-03-05T15:00:00.000Z",
          title: "Standup is back",
        },
        mockService as any,
      );
      expect(result.isError).toBeFalsy();
      const sent = mockService.updateEvent.mock.calls[0][2] as string;
      expect(sent).toContain("EXDATE:20260304T150000Z\r\n");
      expect(sent).not.toMatch(/EXDATE[^\r\n]*20260305T150000Z/);
      expect(sent).toContain("RECURRENCE-ID:20260305T150000Z");
      expect(sent).toContain("SUMMARY:Standup is back");
    });

    it("span=all moving the series keeps cancellations and overrides attached", async () => {
      const result = await handleCalendarTool(
        "update_event",
        {
          calendar: "prov/Cal",
          uid: "standup",
          span: "all",
          start: "2026-03-02T16:00:00.000Z",
          end: "2026-03-02T16:30:00.000Z",
        },
        mockService as any,
      );
      expect(result.isError).toBeFalsy();
      const sent = mockService.updateEvent.mock.calls[0][2] as string;
      expect(sent).toMatch(/EXDATE[^\r\n]*20260304T1[16]0000/);
      expect(sent).toMatch(/EXDATE[^\r\n]*20260305T1[16]0000/);
      expect(sent).toMatch(/RECURRENCE-ID[^\r\n]*20260306T1[16]0000/);
      expect(sent).not.toContain("20260304T150000Z");
    });
  });

  describe("update_event span=future (#38)", () => {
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
      "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=20",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:standup",
      "RECURRENCE-ID:20260309T150000Z",
      "DTSTAMP:20260301T000000Z",
      "DTSTART:20260309T160000Z",
      "DTEND:20260309T163000Z",
      "SUMMARY:Standup moved",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const EXISTING = {
      uid: "standup",
      calendarId: "prov/Cal",
      title: "Standup",
      start: "2026-03-02T15:00:00.000Z",
      end: "2026-03-02T15:30:00.000Z",
      allDay: false,
      isRecurring: true,
      location: "Room A",
      attendees: [],
      organizer: null,
    };

    beforeEach(() => {
      vi.clearAllMocks();
      // The new series' DTSTART is written in the configured zone; pin it so
      // the assertions below do not depend on the host clock.
      vi.stubEnv("TZ", "UTC");
      mockService.getEventWithMeta.mockResolvedValue({
        event: EXISTING,
        meta: { url: "/cal/standup.ics", etag: '"s1"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValue({
        data: SERIES,
        url: "/cal/standup.ics",
        etag: '"s1"',
      });
      mockService.createEvent.mockImplementation(
        async (_cal: string, _ics: string, uid: string) => ({
          ...EXISTING,
          uid,
        }),
      );
      mockService.updateEvent.mockResolvedValue({});
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("creates the new series with the changes, then ends the old one before the cut", async () => {
      const result = await handleCalendarTool(
        "update_event",
        {
          calendar: "prov/Cal",
          uid: "standup",
          span: "future",
          occurrenceDate: "2026-04-06T15:00:00.000Z",
          title: "Standup v2",
          start: "2026-04-06T16:00:00.000Z",
          end: "2026-04-06T16:30:00.000Z",
        },
        mockService as any,
      );
      expect(result.isError).toBeFalsy();

      expect(mockService.createEvent).toHaveBeenCalledTimes(1);
      const [createCal, tailIcs, newUid] = mockService.createEvent.mock.calls[0];
      expect(createCal).toBe("prov/Cal");
      expect(newUid).not.toBe("standup");
      expect(tailIcs).toContain(`UID:${newUid}`);
      expect(tailIcs).toContain("SUMMARY:Standup v2");
      expect(tailIcs).toContain("LOCATION:Room A");
      expect(tailIcs).toMatch(/DTSTART[^\r\n]*20260406T1[16]0000/);
      expect(tailIcs).toContain("COUNT=15");
      expect(tailIcs).not.toContain("RECURRENCE-ID");

      expect(mockService.updateEvent).toHaveBeenCalledTimes(1);
      const [, oldUid, headIcs, meta] = mockService.updateEvent.mock.calls[0];
      expect(oldUid).toBe("standup");
      expect(headIcs).toContain("UNTIL=20260406T145959Z");
      expect(headIcs).toContain("SUMMARY:Standup\r\n");
      expect(headIcs).toContain("Standup moved");
      expect(meta).toEqual({ url: "/cal/standup.ics", etag: '"s1"' });

      // The new series is written before the old one is cut.
      expect(mockService.createEvent.mock.invocationCallOrder[0]).toBeLessThan(
        mockService.updateEvent.mock.invocationCallOrder[0],
      );
      // The caller learns the UID the tail lives under.
      expect(JSON.parse(result.content[0].text).event.uid).toBe(newUid);
    });

    it("keeps the series' duration when only start is given", async () => {
      await handleCalendarTool(
        "update_event",
        {
          calendar: "prov/Cal",
          uid: "standup",
          span: "future",
          occurrenceDate: "2026-04-06T15:00:00.000Z",
          start: "2026-04-06T17:00:00.000Z",
        },
        mockService as any,
      );
      const tailIcs = mockService.createEvent.mock.calls[0][1] as string;
      expect(tailIcs).toMatch(/DTSTART[^\r\n]*20260406T1[27]0000/);
      expect(tailIcs).toMatch(/DTEND[^\r\n]*20260406T1[27]3000/);
    });

    it("edits the whole series in place when the cut is at the first occurrence", async () => {
      await handleCalendarTool(
        "update_event",
        {
          calendar: "prov/Cal",
          uid: "standup",
          span: "future",
          occurrenceDate: "2026-03-02T15:00:00.000Z",
          title: "Standup v2",
        },
        mockService as any,
      );
      expect(mockService.createEvent).not.toHaveBeenCalled();
      const [, uid, ics] = mockService.updateEvent.mock.calls[0];
      expect(uid).toBe("standup");
      expect(ics).toContain("SUMMARY:Standup v2");
      expect(ics).toContain("RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=20");
      expect(ics).toContain("RECURRENCE-ID:20260309T150000Z");
    });

    it("asks first when overrides on or after the cut would be discarded", async () => {
      const result = await handleCalendarTool(
        "update_event",
        {
          calendar: "prov/Cal",
          uid: "standup",
          span: "future",
          occurrenceDate: "2026-03-09T15:00:00.000Z",
          title: "Standup v2",
        },
        mockService as any,
      );
      expect(result.resultType).toBe("input_required");
      expect(JSON.stringify(result.inputRequests.confirm_update_event)).toContain(
        "discards 1 per-occurrence change",
      );
      expect(mockService.createEvent).not.toHaveBeenCalled();
      expect(mockService.updateEvent).not.toHaveBeenCalled();

      const confirmedResult = await handleCalendarTool(
        "update_event",
        {
          calendar: "prov/Cal",
          uid: "standup",
          span: "future",
          occurrenceDate: "2026-03-09T15:00:00.000Z",
          title: "Standup v2",
        },
        mockService as any,
        confirmed("confirm_update_event"),
      );
      expect(confirmedResult.isError).toBeFalsy();
      expect(mockService.createEvent).toHaveBeenCalledTimes(1);
    });

    it("rejects a cut that is not an occurrence of the series", async () => {
      const result = await handleCalendarTool(
        "update_event",
        {
          calendar: "prov/Cal",
          uid: "standup",
          span: "future",
          occurrenceDate: "2026-04-07T15:00:00.000Z",
          title: "x",
        },
        mockService as any,
      );
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).error).toBe("VALIDATION_FAILED");
      expect(mockService.createEvent).not.toHaveBeenCalled();
    });

    it("rejects span=future without occurrenceDate, and past the end of the series", async () => {
      const missing = await handleCalendarTool(
        "update_event",
        { calendar: "prov/Cal", uid: "standup", span: "future", title: "x" },
        mockService as any,
      );
      expect(missing.isError).toBe(true);
      expect(missing.content[0].text).toContain("occurrenceDate");

      const past = await handleCalendarTool(
        "update_event",
        {
          calendar: "prov/Cal",
          uid: "standup",
          span: "future",
          occurrenceDate: "2027-01-01T00:00:00.000Z",
          title: "x",
        },
        mockService as any,
      );
      expect(past.isError).toBe(true);
      expect(JSON.parse(past.content[0].text).error).toBe("VALIDATION_FAILED");
      expect(mockService.createEvent).not.toHaveBeenCalled();
      expect(mockService.updateEvent).not.toHaveBeenCalled();
    });

    it("treats span=future on a non-recurring event as a plain update", async () => {
      mockService.getEventWithMeta.mockResolvedValue({
        event: { ...EXISTING, uid: "one-off", isRecurring: false },
        meta: { url: "/cal/one-off.ics", etag: '"o1"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValue({
        data: SERIES.replace("RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=20\r\n", ""),
        url: "/cal/one-off.ics",
        etag: '"o1"',
      });
      const result = await handleCalendarTool(
        "update_event",
        { calendar: "prov/Cal", uid: "one-off", span: "future", title: "Renamed" },
        mockService as any,
      );
      expect(result.isError).toBeFalsy();
      expect(mockService.createEvent).not.toHaveBeenCalled();
      expect(mockService.updateEvent.mock.calls[0][2]).toContain("SUMMARY:Renamed");
    });
  });

  describe("delete_event span=future (#41)", () => {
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
      "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=20",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:standup",
      "RECURRENCE-ID:20260309T150000Z",
      "DTSTAMP:20260301T000000Z",
      "DTSTART:20260309T160000Z",
      "DTEND:20260309T163000Z",
      "SUMMARY:Standup moved",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:standup",
      "RECURRENCE-ID:20260420T150000Z",
      "DTSTAMP:20260301T000000Z",
      "DTSTART:20260420T160000Z",
      "DTEND:20260420T163000Z",
      "SUMMARY:Standup moved later",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    beforeEach(() => {
      vi.clearAllMocks();
      mockService.getEventWithMeta.mockResolvedValue({
        event: { uid: "standup", isRecurring: true, allDay: false },
        meta: { url: "/cal/standup.ics", etag: '"s1"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValue({
        data: SERIES,
        url: "/cal/standup.ics",
        etag: '"s1"',
      });
      mockService.updateEvent.mockResolvedValue({});
      mockService.deleteEvent.mockResolvedValue(undefined);
    });

    it("asks for confirmation before cutting the series", async () => {
      const result = await handleCalendarTool(
        "delete_event",
        {
          calendar: "prov/Cal",
          uid: "standup",
          span: "future",
          occurrenceDate: "2026-04-06T15:00:00.000Z",
        },
        mockService as any,
      );
      expect(result.resultType).toBe("input_required");
      expect(JSON.stringify(result.inputRequests.confirm_delete_event)).toContain(
        "Mon, Apr 6, 2026",
      );
      expect(mockService.updateEvent).not.toHaveBeenCalled();
      expect(mockService.deleteEvent).not.toHaveBeenCalled();
    });

    it("ends the series before the occurrence, keeping earlier overrides, once confirmed", async () => {
      const result = await handleCalendarTool(
        "delete_event",
        {
          calendar: "prov/Cal",
          uid: "standup",
          span: "future",
          occurrenceDate: "2026-04-06T15:00:00.000Z",
        },
        mockService as any,
        chose("future"),
      );
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(result.content[0].text)).toEqual({ deleted: true, uid: "standup" });
      expect(mockService.deleteEvent).not.toHaveBeenCalled();
      const [cal, uid, ics, meta] = mockService.updateEvent.mock.calls[0];
      expect(cal).toBe("prov/Cal");
      expect(uid).toBe("standup");
      expect(meta).toEqual({ url: "/cal/standup.ics", etag: '"s1"' });
      expect(ics).toContain("UNTIL=20260406T145959Z");
      expect(ics).not.toContain("COUNT=20");
      expect(ics).toContain("SUMMARY:Standup moved\r\n");
      expect(ics).not.toContain("Standup moved later");
    });

    it("deletes the whole object when the cut is at the first occurrence", async () => {
      const result = await handleCalendarTool(
        "delete_event",
        {
          calendar: "prov/Cal",
          uid: "standup",
          span: "future",
          occurrenceDate: "2026-03-02T15:00:00.000Z",
        },
        mockService as any,
        chose("all"),
      );
      expect(result.isError).toBeFalsy();
      expect(mockService.updateEvent).not.toHaveBeenCalled();
      expect(mockService.deleteEvent).toHaveBeenCalledWith("prov/Cal", "standup", {
        url: "/cal/standup.ics",
        etag: '"s1"',
      });
    });

    const askFor = (args: Record<string, unknown>, ctx?: ServerContext) =>
      handleCalendarTool(
        "delete_event",
        {
          calendar: "prov/Cal",
          uid: "standup",
          occurrenceDate: "2026-04-06T15:00:00.000Z",
          ...args,
        },
        mockService as any,
        ctx,
      );
    const choiceField = (result: any) =>
      result.inputRequests.confirm_delete_event.params.requestedSchema.properties.choice;

    it("asks which occurrences to delete, starting from the requested span (#198)", async () => {
      const result = await askFor({ span: "future" });
      expect(result.resultType).toBe("input_required");
      const field = choiceField(result);
      expect(field.title).toBe("Delete which?");
      expect(field.default).toBe("future");
      expect(field.oneOf).toEqual([
        { const: "this", title: expect.stringMatching(/^Just this one \(Mon, Apr 6, 2026/) },
        { const: "future", title: "This and all later ones" },
        { const: "all", title: "The entire series" },
        { const: "cancel", title: "Cancel" },
      ]);
      expect(mockService.updateEvent).not.toHaveBeenCalled();
      expect(mockService.deleteEvent).not.toHaveBeenCalled();
    });

    it("says that removing occurrences of someone else's invitation declines them (#198)", async () => {
      mockService.getEventWithMeta.mockResolvedValue({
        event: {
          uid: "standup",
          title: "Standup",
          isRecurring: true,
          allDay: false,
          organizer: { name: "Kathy", email: "kathy@example.com" },
          attendees: [
            { name: null, email: "user@example.com", status: null, role: null, type: "INDIVIDUAL" },
          ],
        },
        meta: { url: "/cal/standup.ics", etag: '"s1"' },
      });
      const result = await askFor({ span: "all" });
      expect(result.inputRequests.confirm_delete_event.params.message).toMatch(
        /This is Kathy's invitation: whatever you remove, Kathy is usually told you declined it, and restoring it later does not take that back\.$/,
      );

      // Excluding one date declines it too, so on an invitation it is asked.
      const one = await askFor({ span: "this" });
      expect(one.resultType).toBe("input_required");
      expect(
        one.inputRequests.confirm_delete_event.params.requestedSchema.properties.confirm.title,
      ).toBe("Decline and remove it?");
      expect(mockService.updateEvent).not.toHaveBeenCalled();
      const confirmedOne = await askFor({ span: "this" }, confirmed("confirm_delete_event"));
      expect(confirmedOne.isError).toBeFalsy();
      expect(mockService.updateEvent.mock.calls[0][2]).toContain("EXDATE");
    });

    it("asks the same question for span=all when an occurrence is named (#198)", async () => {
      const result = await askFor({ span: "all" });
      expect(choiceField(result).default).toBe("all");
      expect(mockService.deleteEvent).not.toHaveBeenCalled();
    });

    it("does not offer 'this and later' when that would be the whole series", async () => {
      const result = await askFor({ span: "future", occurrenceDate: "2026-03-02T15:00:00.000Z" });
      const field = choiceField(result);
      expect(field.oneOf.map((o: { const: string }) => o.const)).toEqual(["this", "all", "cancel"]);
      expect(field.default).toBe("all");
      expect(result.inputRequests.confirm_delete_event.params.message).toContain(
        "is its first occurrence",
      );
    });

    it("excludes just the occurrence when the user picks it", async () => {
      const result = await askFor({ span: "all" }, chose("this"));
      expect(result.isError).toBeFalsy();
      expect(mockService.deleteEvent).not.toHaveBeenCalled();
      const [, , ics, meta] = mockService.updateEvent.mock.calls[0];
      expect(ics).toContain("EXDATE");
      expect(ics).not.toContain("UNTIL=");
      expect(meta).toEqual({ url: "/cal/standup.ics", etag: '"s1"' });
    });

    it("deletes the whole series when the user picks it", async () => {
      const result = await askFor({ span: "future" }, chose("all"));
      expect(result.isError).toBeFalsy();
      expect(mockService.updateEvent).not.toHaveBeenCalled();
      expect(mockService.deleteEvent).toHaveBeenCalledWith("prov/Cal", "standup", {
        url: "/cal/standup.ics",
        etag: '"s1"',
      });
    });

    it.each([
      ["Cancel", chose("cancel")],
      ["an answer that was not offered", chose("everything")],
      ["a yes/no answer to the old question", confirmed("confirm_delete_event")],
    ])("changes nothing on %s", async (_label, ctx) => {
      const result = await askFor({ span: "all" }, ctx);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).error).toBe("CONFIRMATION_DECLINED");
      expect(mockService.updateEvent).not.toHaveBeenCalled();
      expect(mockService.deleteEvent).not.toHaveBeenCalled();
    });

    it("does not offer 'this and later' once that option is gone, even if answered", async () => {
      const result = await askFor(
        { span: "future", occurrenceDate: "2026-03-02T15:00:00.000Z" },
        chose("future"),
      );
      expect(result.isError).toBe(true);
      expect(mockService.updateEvent).not.toHaveBeenCalled();
      expect(mockService.deleteEvent).not.toHaveBeenCalled();
    });

    it("does what was asked without a question when PIM_MCP_CONFIRM=off", async () => {
      vi.stubEnv("PIM_MCP_CONFIRM", "off");
      const result = await askFor({ span: "future" });
      expect(result.isError).toBeFalsy();
      expect(mockService.updateEvent.mock.calls[0][2]).toContain("UNTIL=20260406T145959Z");
    });

    it("offers only this one or the series when the series cannot be cut (RDATE only)", async () => {
      mockService.fetchRawCalendarObject.mockResolvedValue({
        data: [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "BEGIN:VEVENT",
          "UID:standup",
          "DTSTAMP:20260101T000000Z",
          "DTSTART:20260302T150000Z",
          "DTEND:20260302T153000Z",
          "RDATE:20260406T150000Z,20260504T150000Z",
          "SUMMARY:Standup",
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n"),
        url: "/cal/standup.ics",
        etag: '"s1"',
      });
      const result = await askFor({ span: "all" });
      const field = choiceField(result);
      expect(field.oneOf.map((o: { const: string }) => o.const)).toEqual(["this", "all", "cancel"]);
      expect(field.default).toBe("all");

      const confirmedAll = await askFor({ span: "all" }, chose("all"));
      expect(confirmedAll.isError).toBeFalsy();
      expect(mockService.deleteEvent).toHaveBeenCalled();
    });

    it("falls back to the whole-series question when span=all names an unreadable occurrence", async () => {
      const result = await askFor({ span: "all", occurrenceDate: "not a date" });
      expect(result.resultType).toBe("input_required");
      expect(
        result.inputRequests.confirm_delete_event.params.requestedSchema.properties.confirm,
      ).toBeDefined();
      expect(mockService.fetchRawCalendarObject).not.toHaveBeenCalled();
    });

    it("still excludes one occurrence for span=this without asking", async () => {
      const result = await askFor({ span: "this" });
      expect(result.resultType).toBeUndefined();
      expect(result.isError).toBeFalsy();
      expect(mockService.updateEvent.mock.calls[0][2]).toContain("EXDATE");
    });

    it("rejects span=future without occurrenceDate", async () => {
      const result = await handleCalendarTool(
        "delete_event",
        { calendar: "prov/Cal", uid: "standup", span: "future" },
        mockService as any,
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("occurrenceDate");
      expect(mockService.fetchRawCalendarObject).not.toHaveBeenCalled();
    });

    it("rejects span=future on a non-recurring event without touching it", async () => {
      mockService.getEventWithMeta.mockResolvedValue({
        event: { uid: "one-off", isRecurring: false, allDay: false },
        meta: { url: "/cal/one-off.ics", etag: '"o1"' },
      });
      const result = await handleCalendarTool(
        "delete_event",
        {
          calendar: "prov/Cal",
          uid: "one-off",
          span: "future",
          occurrenceDate: "2026-03-02T15:00:00.000Z",
        },
        mockService as any,
        confirmed("confirm_delete_event"),
      );
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).error).toBe("VALIDATION_FAILED");
      expect(mockService.deleteEvent).not.toHaveBeenCalled();
      expect(mockService.updateEvent).not.toHaveBeenCalled();
    });
  });

  describe("ORGANIZER injection (CalDAV 412 fix)", () => {
    it("create_event injects ORGANIZER from account when attendees are present", async () => {
      mockService.createEvent.mockResolvedValue({ uid: "new-1", title: "Meeting" });

      await handleCalendarTool(
        "create_event",
        {
          calendar: "mailbox/Calendar",
          title: "Meeting",
          start: "2026-03-10T14:00:00Z",
          end: "2026-03-10T15:00:00Z",
          attendees: [{ email: "alice@example.com" }],
        },
        mockService as any,
      );

      expect(mockService.getAccountEmail).toHaveBeenCalledWith("mailbox/Calendar");
      const icsArg = mockService.createEvent.mock.calls[0][1];
      expect(icsArg).toMatch(/ORGANIZER[^\r\n]*mailto:user@example\.com/i);
      expect(icsArg).toContain("alice@example.com");
    });

    it("create_event does NOT inject ORGANIZER when no attendees", async () => {
      mockService.createEvent.mockResolvedValue({ uid: "new-1", title: "Solo" });

      await handleCalendarTool(
        "create_event",
        {
          calendar: "mailbox/Calendar",
          title: "Solo",
          start: "2026-03-10T14:00:00Z",
          end: "2026-03-10T15:00:00Z",
        },
        mockService as any,
      );

      const icsArg = mockService.createEvent.mock.calls[0][1];
      expect(icsArg).not.toMatch(/^ORGANIZER/m);
    });

    it("update_event injects account ORGANIZER when adding attendees to organizer-less event", async () => {
      mockService.getEventWithMeta.mockResolvedValue({
        event: {
          uid: "evt-1",
          title: "Meeting",
          isRecurring: false,
          recurrenceRule: null,
          start: "2026-03-10T14:00:00Z",
          end: "2026-03-10T15:00:00Z",
          allDay: false,
          location: null,
          description: null,
          attendees: [],
          organizer: null,
          alarms: [],
          categories: [],
          availability: null,
        },
        meta: { url: "/cal/evt-1.ics", etag: '"e1"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValue({
        data: [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "BEGIN:VEVENT",
          "UID:evt-1",
          "DTSTAMP:20260301T000000Z",
          "DTSTART:20260310T140000Z",
          "DTEND:20260310T150000Z",
          "SUMMARY:Meeting",
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n"),
        url: "/cal/evt-1.ics",
        etag: '"e1"',
      });
      mockService.updateEvent.mockResolvedValue({ uid: "evt-1" });

      await handleCalendarTool(
        "update_event",
        {
          calendar: "mailbox/Calendar",
          uid: "evt-1",
          attendees: [{ email: "alice@example.com" }],
        },
        mockService as any,
      );

      const icsArg = mockService.updateEvent.mock.calls[0][2];
      expect(icsArg).toMatch(/ORGANIZER[^\r\n]*mailto:user@example\.com/i);
      expect(icsArg).toContain("alice@example.com");
    });

    it("update_event preserves existing ORGANIZER instead of overwriting with account", async () => {
      mockService.getEventWithMeta.mockResolvedValue({
        event: {
          uid: "evt-1",
          title: "Meeting",
          isRecurring: false,
          recurrenceRule: null,
          start: "2026-03-10T14:00:00Z",
          end: "2026-03-10T15:00:00Z",
          allDay: false,
          location: null,
          description: null,
          attendees: [{ email: "bob@example.com" }],
          organizer: { email: "alice@example.com", name: "Alice" },
          alarms: [],
          categories: [],
          availability: null,
        },
        meta: { url: "/cal/evt-1.ics", etag: '"e1"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValue({
        data: [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "BEGIN:VEVENT",
          "UID:evt-1",
          "DTSTAMP:20260301T000000Z",
          "DTSTART:20260310T140000Z",
          "DTEND:20260310T150000Z",
          "SUMMARY:Meeting",
          "ORGANIZER;CN=Alice:mailto:alice@example.com",
          "ATTENDEE:mailto:bob@example.com",
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n"),
        url: "/cal/evt-1.ics",
        etag: '"e1"',
      });
      mockService.updateEvent.mockResolvedValue({ uid: "evt-1" });

      await handleCalendarTool(
        "update_event",
        { calendar: "mailbox/Calendar", uid: "evt-1", title: "Renamed" },
        mockService as any,
      );

      const icsArg = mockService.updateEvent.mock.calls[0][2];
      expect(icsArg).toMatch(/ORGANIZER[^\r\n]*mailto:alice@example\.com/i);
      expect(icsArg).not.toContain("user@example.com");
    });
  });

  describe("availability / free-busy", () => {
    it("update_event schema exposes availability enum", () => {
      const tool = CALENDAR_TOOLS.find((t) => t.name === "update_event")!;
      const props = (tool.inputSchema as any).properties;
      expect(props.availability).toBeDefined();
      expect(props.availability.enum).toEqual(["busy", "free"]);
    });

    it("create_event schema exposes availability enum", () => {
      const tool = CALENDAR_TOOLS.find((t) => t.name === "create_event")!;
      const props = (tool.inputSchema as any).properties;
      expect(props.availability).toBeDefined();
      expect(props.availability.enum).toEqual(["busy", "free"]);
    });

    it("create_event sets TRANSP:TRANSPARENT when availability is 'free'", async () => {
      mockService.createEvent.mockResolvedValue({ uid: "new-1" });

      await handleCalendarTool(
        "create_event",
        {
          calendar: "mailbox/Calendar",
          title: "Focus",
          start: "2026-03-10T14:00:00Z",
          end: "2026-03-10T15:00:00Z",
          availability: "free",
        },
        mockService as any,
      );

      const icsArg = mockService.createEvent.mock.calls[0][1];
      expect(icsArg).toContain("TRANSP:TRANSPARENT");
    });

    it("update_event preserves existing 'free' availability when not provided", async () => {
      mockService.getEventWithMeta.mockResolvedValue({
        event: {
          uid: "evt-1",
          title: "Focus",
          isRecurring: false,
          recurrenceRule: null,
          start: "2026-03-10T14:00:00Z",
          end: "2026-03-10T15:00:00Z",
          allDay: false,
          location: null,
          description: null,
          attendees: [],
          organizer: null,
          alarms: [],
          categories: [],
          availability: "free",
        },
        meta: { url: "/cal/evt-1.ics", etag: '"e1"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValue({
        data: [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "BEGIN:VEVENT",
          "UID:evt-1",
          "DTSTAMP:20260301T000000Z",
          "DTSTART:20260310T140000Z",
          "DTEND:20260310T150000Z",
          "SUMMARY:Focus",
          "TRANSP:TRANSPARENT",
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n"),
        url: "/cal/evt-1.ics",
        etag: '"e1"',
      });
      mockService.updateEvent.mockResolvedValue({ uid: "evt-1" });

      await handleCalendarTool(
        "update_event",
        { calendar: "mailbox/Calendar", uid: "evt-1", title: "Focus Block" },
        mockService as any,
      );

      const icsArg = mockService.updateEvent.mock.calls[0][2];
      expect(icsArg).toContain("TRANSP:TRANSPARENT");
    });

    it("update_event overrides availability from 'busy' to 'free'", async () => {
      mockService.getEventWithMeta.mockResolvedValue({
        event: {
          uid: "evt-1",
          title: "Meeting",
          isRecurring: false,
          recurrenceRule: null,
          start: "2026-03-10T14:00:00Z",
          end: "2026-03-10T15:00:00Z",
          allDay: false,
          location: null,
          description: null,
          attendees: [],
          organizer: null,
          alarms: [],
          categories: [],
          availability: "busy",
        },
        meta: { url: "/cal/evt-1.ics", etag: '"e1"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValue({
        data: [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "BEGIN:VEVENT",
          "UID:evt-1",
          "DTSTAMP:20260301T000000Z",
          "DTSTART:20260310T140000Z",
          "DTEND:20260310T150000Z",
          "SUMMARY:Meeting",
          "TRANSP:OPAQUE",
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n"),
        url: "/cal/evt-1.ics",
        etag: '"e1"',
      });
      mockService.updateEvent.mockResolvedValue({ uid: "evt-1" });

      await handleCalendarTool(
        "update_event",
        { calendar: "mailbox/Calendar", uid: "evt-1", availability: "free" },
        mockService as any,
      );

      const icsArg = mockService.updateEvent.mock.calls[0][2];
      expect(icsArg).toContain("TRANSP:TRANSPARENT");
    });
  });

  describe("update_event span=all on recurring event (master mutation)", () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("update_event span=all on a recurring event preserves RRULE, EXDATE, overrides, PARTSTAT, STATUS", async () => {
      const MASTER = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//test//EN",
        "BEGIN:VEVENT",
        "UID:weekly-9",
        "DTSTAMP:20260301T000000Z",
        "DTSTART:20260302T150000Z",
        "DTEND:20260302T153000Z",
        "SUMMARY:Weekly sync",
        "STATUS:TENTATIVE",
        "SEQUENCE:1",
        "RRULE:FREQ=WEEKLY;BYDAY=MO",
        "EXDATE:20260316T150000Z",
        "ORGANIZER;CN=alice:mailto:alice@example.com",
        "ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@example.com",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:weekly-9",
        "RECURRENCE-ID:20260309T150000Z",
        "DTSTAMP:20260301T000000Z",
        "DTSTART:20260309T160000Z",
        "DTEND:20260309T163000Z",
        "SUMMARY:Weekly sync (moved)",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");

      mockService.getEventWithMeta.mockResolvedValueOnce({
        event: {
          uid: "weekly-9",
          calendarId: "mailbox/Calendar",
          title: "Weekly sync",
          start: "2026-03-02T15:00:00.000Z",
          end: "2026-03-02T15:30:00.000Z",
          allDay: false,
          isRecurring: true,
          recurrenceRule: "FREQ=WEEKLY;BYDAY=MO",
          organizer: { email: "alice@example.com", name: "alice" },
          attendees: [{ email: "bob@example.com" }],
        },
        meta: { url: "https://dav.example.com/cal/weekly-9.ics", etag: '"e9"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValueOnce({
        data: MASTER,
        url: "https://dav.example.com/cal/weekly-9.ics",
        etag: '"e9"',
      });
      mockService.updateEvent.mockResolvedValueOnce({ uid: "weekly-9" });

      const result = await handleCalendarTool(
        "update_event",
        { calendar: "mailbox/Calendar", uid: "weekly-9", span: "all", title: "Weekly sync v2" },
        mockService as any,
      );

      expect(result.isError).toBeFalsy();
      const sentIcs = mockService.updateEvent.mock.calls[0][2] as string;
      expect(sentIcs).toContain("SUMMARY:Weekly sync v2");
      expect(sentIcs).toContain("RRULE:FREQ=WEEKLY;BYDAY=MO");
      expect(sentIcs).toContain("EXDATE:20260316T150000Z");
      expect(sentIcs).toContain("RECURRENCE-ID:20260309T150000Z");
      expect(sentIcs).toContain("PARTSTAT=ACCEPTED");
      expect(sentIcs).toContain("STATUS:TENTATIVE");
    });
  });
  describe("update_event forwards every updatable field (#67)", () => {
    const RECURRING = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//test//EN",
      "BEGIN:VEVENT",
      "UID:fwd-1",
      "DTSTAMP:20260301T000000Z",
      "DTSTART:20260302T150000Z",
      "DTEND:20260302T153000Z",
      "SUMMARY:Old title",
      "LOCATION:Old room",
      "DESCRIPTION:Old notes",
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const EXISTING = {
      uid: "fwd-1",
      calendarId: "mailbox/Calendar",
      title: "Old title",
      start: "2026-03-02T15:00:00.000Z",
      end: "2026-03-02T15:30:00.000Z",
      allDay: false,
      location: "Old room",
      description: "Old notes",
      status: null,
      isRecurring: true,
      occurrenceDate: null,
      url: null,
      availability: null,
      attendees: [],
      organizer: { email: "me@example.com", name: null },
      recurrenceRule: "FREQ=WEEKLY;BYDAY=MO",
      created: null,
      lastModified: null,
      alarms: [],
      categories: [],
      geo: null,
    };

    /** One value for every field the handler copies, so a dropped one is visible. */
    const ALL_FIELDS = {
      title: "New title",
      start: "2026-03-09T16:00:00.000Z",
      end: "2026-03-09T17:00:00.000Z",
      location: "New room",
      description: "New notes",
      attendees: [{ email: "bob@example.com" }],
      alarms: [{ type: "relative" as const, trigger: -600 }],
      categories: ["Work", "Sync"],
      availability: "free" as const,
    };

    function expectAllFieldsIn(ics: string) {
      expect(ics).toContain("SUMMARY:New title");
      expect(ics).toContain("LOCATION:New room");
      expect(ics).toContain("DESCRIPTION:New notes");
      expect(ics).toContain("mailto:bob@example.com");
      expect(ics).toContain("TRIGGER:-PT10M");
      expect(ics).toContain("CATEGORIES:Work,Sync");
      expect(ics).toContain("TRANSP:TRANSPARENT");
      expect(ics).toMatch(/DTSTART[^\r\n]*20260309T1[67]0000/);
      expect(ics).toMatch(/DTEND[^\r\n]*20260309T1[78]0000/);
    }

    beforeEach(() => {
      vi.clearAllMocks();
      // The handler writes DTSTART in the configured zone; pin it so the
      // assertions below do not depend on the host clock.
      vi.stubEnv("TZ", "UTC");
      mockService.getEventWithMeta.mockResolvedValue({
        event: EXISTING,
        meta: { url: "/cal/fwd-1.ics", etag: '"e1"' },
      });
      mockService.fetchRawCalendarObject.mockResolvedValue({
        data: RECURRING,
        url: "/cal/fwd-1.ics",
        etag: '"e1"',
      });
      mockService.updateEvent.mockResolvedValue({ uid: "fwd-1" });
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("master branch (span=all) writes every field into the master VEVENT", async () => {
      const result = await handleCalendarTool(
        "update_event",
        { calendar: "mailbox/Calendar", uid: "fwd-1", span: "all", ...ALL_FIELDS },
        mockService as any,
      );
      expect(result.isError).toBeFalsy();
      const sent = mockService.updateEvent.mock.calls[0][2] as string;
      expectAllFieldsIn(sent);
      expect(sent).toContain("RRULE:FREQ=WEEKLY;BYDAY=MO");
    });

    it("exception branch (span=this) writes every field into the override VEVENT", async () => {
      const result = await handleCalendarTool(
        "update_event",
        {
          calendar: "mailbox/Calendar",
          uid: "fwd-1",
          span: "this",
          occurrenceDate: "2026-03-09T15:00:00.000Z",
          ...ALL_FIELDS,
        },
        mockService as any,
      );
      expect(result.isError).toBeFalsy();
      const sent = mockService.updateEvent.mock.calls[0][2] as string;
      const override = sent.slice(sent.indexOf("RECURRENCE-ID"));
      expectAllFieldsIn(override);
      // The master is untouched by a single-occurrence edit.
      const master = sent.slice(0, sent.indexOf("RECURRENCE-ID"));
      expect(master).toContain("SUMMARY:Old title");
    });

    it("leaves fields that were not given alone on both branches", async () => {
      await handleCalendarTool(
        "update_event",
        { calendar: "mailbox/Calendar", uid: "fwd-1", span: "all", title: "Only title" },
        mockService as any,
      );
      const sentAll = mockService.updateEvent.mock.calls[0][2] as string;
      expect(sentAll).toContain("SUMMARY:Only title");
      expect(sentAll).toContain("LOCATION:Old room");
      expect(sentAll).toContain("DESCRIPTION:Old notes");
      expect(sentAll).not.toContain("TRANSP:");

      await handleCalendarTool(
        "update_event",
        {
          calendar: "mailbox/Calendar",
          uid: "fwd-1",
          span: "this",
          occurrenceDate: "2026-03-09T15:00:00.000Z",
          title: "Only title",
        },
        mockService as any,
      );
      const sentThis = mockService.updateEvent.mock.calls[1][2] as string;
      const override = sentThis.slice(sentThis.indexOf("RECURRENCE-ID"));
      expect(override).toContain("SUMMARY:Only title");
      expect(override).toContain("LOCATION:Old room");
      expect(override).toContain("DESCRIPTION:Old notes");
    });
  });

  describe("one provider unreachable (#127)", () => {
    const NEXTCLOUD_DOWN = { provider: "nextcloud", error: "fetch failed" };
    const MAILBOX_WORK = {
      calendarId: "mailbox/Work",
      displayName: "Work",
      color: null,
      description: null,
      timezone: null,
      order: null,
      source: "mailbox",
      readOnly: false,
      url: "/cal/work/",
    };

    /** The next listing finds mailbox reachable and nextcloud not. */
    const nextcloudDown = () =>
      mockService.listReachableCalendars.mockResolvedValueOnce({
        calendars: [MAILBOX_WORK],
        unavailable: [NEXTCLOUD_DOWN],
      });

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("list_calendars returns the reachable calendars and names the unreachable provider", async () => {
      nextcloudDown();
      const result = await handleCalendarTool("list_calendars", {}, mockService as any);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        calendars: [MAILBOX_WORK],
        unavailableProviders: [NEXTCLOUD_DOWN],
      });
      expect(() => v.parse(calendarListSchema, result.structuredContent)).not.toThrow();
    });

    it("list_events across all calendars returns what it could read and says what it skipped", async () => {
      vi.stubEnv("TZ", "UTC");
      nextcloudDown();
      mockService.listEvents.mockResolvedValueOnce([]);
      const result = await handleCalendarTool(
        "list_events",
        { start: "2026-03-01", end: "2026-03-31" },
        mockService as any,
      );
      expect(result.isError).toBeFalsy();
      expect(mockService.listEvents).toHaveBeenCalledWith(
        "mailbox/Work",
        "2026-03-01T00:00:00.000Z",
        "2026-03-31T00:00:00.000Z",
      );
      expect(result.structuredContent.unavailableProviders).toEqual([NEXTCLOUD_DOWN]);
      expect(() => v.parse(eventListSchema, result.structuredContent)).not.toThrow();
    });

    it.each(["summary", "full"])(
      "list_events (%s) reads the calendars more slowly when the server refuses so many at once",
      async (detailLevel) => {
        const names = ["a", "b", "c", "d", "e", "f"];
        mockService.listReachableCalendars.mockResolvedValueOnce({
          calendars: names.map((n) => ({ ...MAILBOX_WORK, calendarId: `mailbox/${n}` })),
          unavailable: [],
        });
        let running = 0;
        const read = detailLevel === "full" ? mockService.listEventsFull : mockService.listEvents;
        read.mockImplementation(async (id: string) => {
          running++;
          const refused = running > 2;
          await new Promise((resolve) => setTimeout(resolve, 1));
          running--;
          if (refused)
            throw new ConnectionError("Collection query failed: 429 Too Many Requests. ");
          return [{ uid: id, calendarId: id }];
        });
        const result = await handleCalendarTool(
          "list_events",
          { start: "2026-03-01", end: "2026-03-31", detailLevel },
          mockService as any,
        );
        read.mockReset();
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent.events.map((e: any) => e.uid)).toEqual(
          names.map((n) => `mailbox/${n}`),
        );
      },
    );

    it("list_events still fails on any other error, asking each calendar once", async () => {
      mockService.listEvents.mockRejectedValue(new Error("Collection query failed: 500 Oops. "));
      const result = await handleCalendarTool(
        "list_events",
        { start: "2026-03-01", end: "2026-03-31", calendars: ["m/a", "m/b"] },
        mockService as any,
      );
      expect(result.isError).toBe(true);
      expect(mockService.listEvents).toHaveBeenCalledTimes(2);
      mockService.listEvents.mockReset();
    });

    it("search_events and get_today_events report the skipped provider too", async () => {
      nextcloudDown();
      mockService.listEvents.mockResolvedValue([]);
      const search = await handleCalendarTool("search_events", { query: "x" }, mockService as any);
      expect(search.structuredContent.unavailableProviders).toEqual([NEXTCLOUD_DOWN]);

      nextcloudDown();
      const today = await handleCalendarTool("get_today_events", {}, mockService as any);
      expect(today.structuredContent.unavailableProviders).toEqual([NEXTCLOUD_DOWN]);
    });

    it("omits unavailableProviders when every provider answered", async () => {
      mockService.listReachableCalendars.mockResolvedValueOnce({
        calendars: [MAILBOX_WORK],
        unavailable: [],
      });
      const result = await handleCalendarTool("list_calendars", {}, mockService as any);
      expect(result.structuredContent).not.toHaveProperty("unavailableProviders");
    });

    it("get_free_busy across all calendars fails rather than report the provider's time as free", async () => {
      mockService.listCalendars.mockRejectedValueOnce(
        new Error('Calendar provider "nextcloud": fetch failed'),
      );
      const result = await handleCalendarTool(
        "get_free_busy",
        { start: "2026-03-02T00:00:00Z", end: "2026-03-03T00:00:00Z" },
        mockService as any,
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("nextcloud");
      expect(mockService.getFreeBusy).not.toHaveBeenCalled();
    });

    it("find_free_slots across all calendars fails the same way", async () => {
      mockService.listCalendars.mockRejectedValueOnce(
        new Error('Calendar provider "nextcloud": fetch failed'),
      );
      const result = await handleCalendarTool(
        "find_free_slots",
        { start: "2026-03-02T00:00:00Z", end: "2026-03-03T00:00:00Z", duration: 30 },
        mockService as any,
      );
      expect(result.isError).toBe(true);
      expect(mockService.findFreeSlots).not.toHaveBeenCalled();
    });
  });
});

describe("caller mistakes are reported as such, not as INTERNAL_ERROR (#150)", () => {
  const WEEKLY = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:weekly",
    "DTSTART:20260101T100000Z",
    "DTEND:20260101T110000Z",
    "RRULE:FREQ=WEEKLY;COUNT=52",
    "SUMMARY:Standup",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const errorOf = (result: { content: Array<{ text: string }> }) =>
    JSON.parse(result.content[0].text).error;

  beforeEach(() => {
    vi.clearAllMocks();
    mockService.getEventWithMeta.mockResolvedValue({
      event: { uid: "weekly", isRecurring: true, allDay: false, occurrenceDate: null },
      meta: { url: "/cal/weekly.ics", etag: '"etag-1"' },
    });
    mockService.fetchRawCalendarObject.mockResolvedValue({
      data: WEEKLY,
      url: "/cal/weekly.ics",
      etag: '"etag-1"',
    });
  });

  it("import_ics reports unparseable content as INVALID_ICS", async () => {
    const result = await handleCalendarTool(
      "import_ics",
      { calendar: "prov/Cal", icsContent: "not ics" },
      mockService as any,
    );
    expect(result.isError).toBe(true);
    expect(errorOf(result)).toBe("INVALID_ICS");
    expect(mockService.createEvent).not.toHaveBeenCalled();
  });

  it("create_event reports an unparseable start as VALIDATION_FAILED", async () => {
    const result = await handleCalendarTool(
      "create_event",
      { calendar: "prov/Cal", title: "x", start: "next tuesday", end: "2026-03-01T10:00:00Z" },
      mockService as any,
    );
    expect(result.isError).toBe(true);
    expect(errorOf(result)).toBe("VALIDATION_FAILED");
    expect(mockService.createEvent).not.toHaveBeenCalled();
  });

  it.each(["list_events", "search_events", "find_free_slots"])(
    "%s reports an inverted range as VALIDATION_FAILED without querying",
    async (name) => {
      const result = await handleCalendarTool(
        name,
        {
          query: "x",
          duration: 30,
          calendars: ["prov/Cal"],
          start: "2026-03-31T00:00:00Z",
          end: "2026-03-01T00:00:00Z",
        },
        mockService as any,
      );
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toBe("VALIDATION_FAILED");
      expect(mockService.listEvents).not.toHaveBeenCalled();
      expect(mockService.listEventsFull).not.toHaveBeenCalled();
      expect(mockService.findFreeSlots).not.toHaveBeenCalled();
    },
  );

  it.each(["update_event", "delete_event"])(
    "%s span=this rejects an unparseable occurrenceDate before writing",
    async (name) => {
      const result = await handleCalendarTool(
        name,
        {
          calendar: "prov/Cal",
          uid: "weekly",
          span: "this",
          occurrenceDate: "garbage",
          title: "x",
        },
        mockService as any,
      );
      expect(result.isError).toBe(true);
      expect(errorOf(result)).toBe("VALIDATION_FAILED");
      // Without the check, delete_event stored `EXDATE:NaN-aNNaN…` on the server.
      expect(mockService.updateEvent).not.toHaveBeenCalled();
    },
  );

  it("passes a server refusal through as WRITE_FAILED", async () => {
    mockService.createEvent.mockRejectedValueOnce(
      new CalendarError("Failed to create event: 507 Insufficient Storage", ErrorCode.WRITE_FAILED),
    );
    const result = await handleCalendarTool(
      "create_event",
      {
        calendar: "prov/Cal",
        title: "x",
        start: "2026-03-01T10:00:00Z",
        end: "2026-03-01T11:00:00Z",
      },
      mockService as any,
    );
    expect(errorOf(result)).toBe("WRITE_FAILED");
    expect(JSON.parse(result.content[0].text).retryable).toBe(false);
  });
});
