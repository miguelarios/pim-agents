/**
 * End-to-end wire conformance: a real MCP client talking to the real server
 * over an in-memory transport pair, on both protocol eras.
 */
import { TOOL_LIST_CACHE_HINT, registerTools, serveHttp } from "@miguelarios/pim-core/mcp";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../main.js";
import type { CalDavService } from "../services/CalDavService.js";
import { CALENDAR_MANAGEMENT_TOOLS } from "../tools/calendarManagementTools.js";
import { CALENDAR_TOOLS } from "../tools/calendarTools.js";

/** Everything the real server registers, in the order it registers it. */
const ALL_TOOLS = [...CALENDAR_TOOLS, ...CALENDAR_MANAGEMENT_TOOLS];

const EVENT = {
  uid: "evt-1",
  calendarId: "mailbox/Work",
  title: "Standup",
  start: "2026-08-01T09:00:00.000Z",
  end: "2026-08-01T09:15:00.000Z",
  allDay: false,
  timeZone: "UTC",
  location: null,
  status: null,
  isRecurring: false,
  occurrenceDate: null,
};

const RECURRING_ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//test//EN",
  "BEGIN:VEVENT",
  "UID:evt-1",
  "DTSTAMP:20260701T000000Z",
  "DTSTART:20260801T090000Z",
  "DTEND:20260801T091500Z",
  "SUMMARY:Standup",
  "RRULE:FREQ=DAILY",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

function fakeService() {
  const service = {
    listCalendars: vi.fn().mockResolvedValue([
      {
        calendarId: "mailbox/Work",
        displayName: "Work",
        color: null,
        description: null,
        timezone: "America/Chicago",
        order: 0,
        source: "mailbox",
        readOnly: false,
        url: "https://example.test/work",
      },
    ]),
    listEvents: vi.fn().mockResolvedValue([EVENT]),
    listEventsFull: vi.fn().mockResolvedValue([EVENT]),
    getEvent: vi.fn().mockResolvedValue(EVENT),
    getEventWithMeta: vi.fn().mockResolvedValue({
      event: { ...EVENT, isRecurring: false },
      meta: { url: "u", etag: "e" },
    }),
    deleteEvent: vi.fn().mockResolvedValue(undefined),
    updateEvent: vi.fn().mockResolvedValue(EVENT),
    createEvent: vi.fn().mockResolvedValue(EVENT),
    fetchRawCalendarObject: vi.fn().mockResolvedValue({ data: RECURRING_ICS, url: "u", etag: "e" }),
    findFreeSlots: vi.fn().mockResolvedValue([]),
    getFreeBusy: vi.fn().mockResolvedValue({
      busy: [{ start: "2026-08-01T09:00:00.000Z", end: "2026-08-01T09:15:00.000Z", type: "busy" }],
      sources: { "mailbox/Work": "server" },
    }),
    getAccountEmail: vi.fn(() => "user@example.com"),
    listProviders: vi.fn(() => ["mailbox"]),
    findCalendarEntry: vi.fn().mockResolvedValue({
      calendarId: "mailbox/Work",
      displayName: "Work",
      url: "https://example.test/work",
      provider: "mailbox",
    }),
    countCalendarObjects: vi.fn().mockResolvedValue(214),
    createCalendar: vi.fn().mockResolvedValue({
      calendarId: "mailbox/Team",
      displayName: "Team",
      url: "https://example.test/team",
      provider: "mailbox",
    }),
    updateCalendarMeta: vi.fn().mockResolvedValue({
      calendarId: "mailbox/Team",
      displayName: "Team",
      url: "https://example.test/work",
      provider: "mailbox",
    }),
    deleteCalendar: vi.fn().mockResolvedValue({
      calendarId: "mailbox/Work",
      displayName: "Work",
      url: "https://example.test/work",
      provider: "mailbox",
    }),
  };
  // Every provider reachable: the listing tools see what listCalendars returns.
  return {
    ...service,
    listReachableCalendars: vi.fn(async () => ({
      calendars: await service.listCalendars(),
      unavailable: [] as Array<{ provider: string; error: string }>,
    })),
  };
}

type Era = "legacy" | "modern";
/**
 * How the test client answers a confirmation. `unsupported` is not an answer
 * but a client shape: one that never declared the `elicitation` capability.
 */
type ElicitAnswer =
  | { action: "accept"; content: Record<string, string | boolean> }
  | { action: "decline" }
  | { action: "unsupported" };

const open = async (
  era: Era,
  service: ReturnType<typeof fakeService>,
  answer: ElicitAnswer = { action: "accept", content: { confirm: true } },
) => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const handle = serveStdio(
    () => {
      const server = new McpServer(
        { name: "@miguelarios/cal-mcp", title: "CalDAV Calendars", version: "0.0.0-test" },
        {
          capabilities: { tools: { listChanged: false } },
          cacheHints: { "tools/list": TOOL_LIST_CACHE_HINT },
        },
      );
      registerTools(server, ALL_TOOLS, service as unknown as CalDavService);
      return server;
    },
    { transport: serverTransport },
  );

  const elicitations: string[] = [];
  const schemas: unknown[] = [];
  const elicitAnswer = answer.action === "unsupported" ? undefined : answer;
  const client = new Client(
    { name: "roundtrip-test", version: "0.0.0" },
    {
      capabilities: elicitAnswer ? { elicitation: {} } : {},
      versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" },
    },
  );
  if (elicitAnswer) {
    client.setRequestHandler("elicitation/create", async (req) => {
      elicitations.push(req.params.message as string);
      schemas.push((req.params as { requestedSchema?: unknown }).requestedSchema);
      return elicitAnswer;
    });
  }
  await client.connect(clientTransport);

  return { client, handle, elicitations, schemas };
};

const openHandles: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(openHandles.splice(0).map((h) => h.close()));
});

const connect = async (...args: Parameters<typeof open>) => {
  const session = await open(...args);
  openHandles.push(session.handle);
  return session;
};

/**
 * Every property name declared anywhere in a JSON Schema, nested objects and
 * array items included, so a naming rule covers the whole advertised surface.
 */
function schemaKeys(schema: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(schema)) {
    for (const s of schema) schemaKeys(s, out);
  } else if (schema && typeof schema === "object") {
    for (const [key, value] of Object.entries(schema)) {
      if (key === "properties" && value && typeof value === "object") {
        for (const name of Object.keys(value)) out.add(name);
      }
      schemaKeys(value, out);
    }
  }
  return out;
}

describe.each<Era>(["legacy", "modern"])("cal-mcp over the wire (%s era)", (era) => {
  it("negotiates the expected protocol era", async () => {
    const { client } = await connect(era, fakeService());
    expect(client.getProtocolEra()).toBe(era);
  });

  it("advertises title, annotations and outputSchema for every tool", async () => {
    const { client } = await connect(era, fakeService());
    const { tools } = await client.listTools();

    expect(tools).toHaveLength(ALL_TOOLS.length);
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.outputSchema, tool.name).toBeDefined();
      expect(tool.annotations, tool.name).toMatchObject({
        readOnlyHint: expect.any(Boolean),
        destructiveHint: expect.any(Boolean),
        idempotentHint: expect.any(Boolean),
        openWorldHint: expect.any(Boolean),
      });
    }
  });

  it("names every input parameter and output field in camelCase (#150)", async () => {
    const { client } = await connect(era, fakeService());
    const { tools } = await client.listTools();

    for (const tool of tools) {
      const keys = [...schemaKeys(tool.inputSchema), ...schemaKeys(tool.outputSchema)];
      expect(
        keys.filter((k) => !/^[a-z][a-zA-Z0-9]*$/.test(k)),
        tool.name,
      ).toEqual([]);
    }
  });

  it("returns tools in a stable order across calls", async () => {
    const { client } = await connect(era, fakeService());
    const first = (await client.listTools()).tools.map((t) => t.name);
    const second = (await client.listTools()).tools.map((t) => t.name);
    expect(second).toEqual(first);
    expect(first).toEqual(ALL_TOOLS.map((t) => t.name));
  });

  it("returns structuredContent matching the advertised outputSchema", async () => {
    const { client } = await connect(era, fakeService());
    const result = await client.callTool({ name: "list_calendars", arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      calendars: [{ calendarId: "mailbox/Work", timezone: "America/Chicago", order: 0 }],
    });
  });

  it("lists the reachable providers and reports the unreachable one over the wire (#127)", async () => {
    const service = fakeService();
    const down = [{ provider: "nextcloud", error: "fetch failed (EHOSTUNREACH)" }];
    service.listReachableCalendars.mockImplementation(async () => ({
      calendars: await service.listCalendars(),
      unavailable: down,
    }));
    const { client } = await connect(era, service);
    // Listing first makes the client validate structuredContent against the
    // advertised (converted) outputSchema, not only the valibot one.
    await client.listTools();

    const calendars = await client.callTool({ name: "list_calendars", arguments: {} });
    expect(calendars.isError).toBeFalsy();
    expect(calendars.structuredContent).toMatchObject({ unavailableProviders: down });

    const events = await client.callTool({
      name: "list_events",
      arguments: { start: "2026-08-01T00:00:00Z", end: "2026-08-02T00:00:00Z" },
    });
    expect(events.isError).toBeFalsy();
    expect(events.structuredContent).toMatchObject({ unavailableProviders: down });
  });

  it("expands events into structuredContent", async () => {
    const { client } = await connect(era, fakeService());
    const result = await client.callTool({
      name: "list_events",
      arguments: { start: "2026-08-01T00:00:00Z", end: "2026-08-02T00:00:00Z" },
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { events: unknown[] }).events).toHaveLength(1);
  });

  it("sends timed events in TZ and all-day events as dates, schema-valid", async () => {
    vi.stubEnv("TZ", "America/Chicago");
    const service = fakeService();
    service.listEvents.mockResolvedValue([
      { ...EVENT, start: "2026-11-16T14:30:00.000Z", end: "2026-11-16T15:30:00.000Z" },
      {
        ...EVENT,
        uid: "evt-2",
        allDay: true,
        timeZone: null,
        start: "2026-11-16T00:00:00.000Z",
        end: "2026-11-17T00:00:00.000Z",
      },
    ]);
    const { client } = await connect(era, service);
    const result = await client.callTool({
      name: "list_events",
      arguments: { start: "2026-11-16T00:00:00Z", end: "2026-11-17T00:00:00Z" },
    });

    expect(result.isError).toBeFalsy();
    const { events } = result.structuredContent as {
      events: Array<{ start: string; end: string; timeZone: string | null }>;
    };
    expect(events.map((e) => [e.start, e.end, e.timeZone])).toEqual([
      ["2026-11-16T08:30:00-06:00", "2026-11-16T09:30:00-06:00", "UTC"],
      ["2026-11-16", "2026-11-17", null],
    ]);
  });

  it("queries only the calendars named in `calendars` over the wire (#49)", async () => {
    const service = fakeService();
    const { client } = await connect(era, service);
    const result = await client.callTool({
      name: "list_events",
      arguments: {
        start: "2026-08-01T00:00:00Z",
        end: "2026-08-02T00:00:00Z",
        calendars: ["mailbox/Work", "mailbox/Team"],
      },
    });

    expect(result.isError).toBeFalsy();
    expect(service.listCalendars).not.toHaveBeenCalled();
    expect(service.listEvents.mock.calls.map((c) => c[0])).toEqual([
      "mailbox/Work",
      "mailbox/Team",
    ]);
  });

  it("returns calendar sharing that validates against the wire schema, and gates sharing (#47)", async () => {
    const sharing = {
      canBeShared: true,
      canBePublished: false,
      protocol: "calendarserver",
      shares: [
        {
          email: "bob@example.com",
          principal: null,
          name: "Bob Jones",
          access: "read-write",
          status: "pending",
        },
      ],
    };
    const service = {
      ...fakeService(),
      getCalendarSharing: vi.fn().mockResolvedValue(sharing),
      changeCalendarShare: vi.fn().mockResolvedValue(sharing),
    };
    const { client, elicitations } = await connect(era, service, { action: "decline" });
    await client.listTools();

    const read = await client.callTool({
      name: "get_calendar_sharing",
      arguments: { calendar: "mailbox/Work" },
    });
    expect(read.isError).toBeFalsy();
    expect(read.structuredContent).toEqual({ calendarId: "mailbox/Work", ...sharing });
    expect(elicitations).toHaveLength(0);

    await client.callTool({
      name: "share_calendar",
      arguments: { calendar: "mailbox/Work", sharee: "carol@example.com", access: "read" },
    });
    expect(elicitations).toHaveLength(1);
    expect(service.changeCalendarShare).not.toHaveBeenCalled();
  });

  it("returns typed busy periods from get_free_busy that validate against its schema (#48)", async () => {
    const { client } = await connect(era, fakeService());
    const result = await client.callTool({
      name: "get_free_busy",
      arguments: { start: "2026-08-01T00:00:00Z", end: "2026-08-02T00:00:00Z" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      count: 1,
      busy: [{ type: "busy" }],
      sources: { "mailbox/Work": "server" },
    });
  });

  it("rejects malformed arguments without running the handler", async () => {
    const service = fakeService();
    const { client } = await connect(era, service);
    // `duration` must be a number, and start/end are required.
    const result = await client.callTool({
      name: "find_free_slots",
      arguments: { start: "2026-08-01T00:00:00Z", end: "2026-08-02T00:00:00Z", duration: "30" },
    });

    expect(result.isError).toBe(true);
    expect(service.findFreeSlots).not.toHaveBeenCalled();
  });

  it("confirms before deleting a whole series, then deletes", async () => {
    const service = fakeService();
    const { client, elicitations } = await connect(era, service);
    const result = await client.callTool({
      name: "delete_event",
      arguments: { calendar: "mailbox/Work", uid: "evt-1", span: "all" },
    });

    expect(elicitations).toHaveLength(1);
    expect(result.isError).toBeFalsy();
    expect(service.deleteEvent).toHaveBeenCalled();
  });

  it("fails with an actionable error when the client cannot be asked", async () => {
    const service = fakeService();
    const { client, elicitations } = await connect(era, service, { action: "unsupported" });
    const result = await client.callTool({
      name: "delete_event",
      arguments: { calendar: "mailbox/Work", uid: "evt-1", span: "all" },
    });

    expect(elicitations).toHaveLength(0);
    expect(result.isError).toBe(true);
    const [block] = result.content as Array<{ text: string }>;
    expect(JSON.parse(block.text).error).toBe("CONFIRMATION_UNSUPPORTED");
    expect(block.text).toContain("PIM_MCP_CONFIRM=off");
    expect(service.deleteEvent).not.toHaveBeenCalled();
  });

  it("does not delete a series when the user declines", async () => {
    const service = fakeService();
    const { client, elicitations } = await connect(era, service, { action: "decline" });
    const result = await client.callTool({
      name: "delete_event",
      arguments: { calendar: "mailbox/Work", uid: "evt-1", span: "all" },
    });

    expect(elicitations).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(service.deleteEvent).not.toHaveBeenCalled();
  });

  it("returns schema-valid structuredContent when updating one occurrence's attendees and alarms", async () => {
    // The exception branch builds its response from the caller's raw input
    // rather than a server round-trip, so it is the one update path that can
    // drift from the advertised outputSchema.
    const service = fakeService();
    service.getEventWithMeta.mockResolvedValue({
      event: { ...EVENT, isRecurring: true },
      meta: { url: "u", etag: "e" },
    });
    const { client } = await connect(era, service);

    const result = await client.callTool({
      name: "update_event",
      arguments: {
        calendar: "mailbox/Work",
        uid: "evt-1",
        span: "this",
        occurrenceDate: "2026-08-02T09:00:00.000Z",
        attendees: [{ email: "guest@example.com" }],
        alarms: [{ type: "relative", trigger: -600 }],
      },
    });

    expect(result.isError).toBeFalsy();
    const event = (result.structuredContent as { event: Record<string, unknown> }).event;
    expect(event.attendees).toEqual([
      { email: "guest@example.com", name: null, status: null, role: null, type: "person" },
    ]);
    expect(event.alarms).toEqual([
      { type: "relative", trigger: -600, triggerHuman: "10 minutes before" },
    ]);
  });

  it("splits a series for span=future and returns the new series' event (#38)", async () => {
    const service = fakeService();
    service.getEventWithMeta.mockResolvedValue({
      event: { ...EVENT, isRecurring: true },
      meta: { url: "u", etag: "e" },
    });
    service.createEvent.mockImplementation(async (_cal: string, _ics: string, uid: string) => ({
      ...EVENT,
      uid,
      start: "2026-08-05T10:00:00.000Z",
      end: "2026-08-05T10:15:00.000Z",
    }));
    const { client } = await connect(era, service);
    const result = await client.callTool({
      name: "update_event",
      arguments: {
        calendar: "mailbox/Work",
        uid: "evt-1",
        span: "future",
        occurrenceDate: "2026-08-05T09:00:00.000Z",
        start: "2026-08-05T10:00:00.000Z",
        end: "2026-08-05T10:15:00.000Z",
      },
    });

    expect(result.isError).toBeFalsy();
    const event = (result.structuredContent as { event: { uid: string } }).event;
    expect(event.uid).not.toBe("evt-1");
    expect(service.createEvent).toHaveBeenCalledWith(
      "mailbox/Work",
      expect.stringContaining(`UID:${event.uid}`),
      event.uid,
    );
    expect(service.updateEvent).toHaveBeenCalledWith(
      "mailbox/Work",
      "evt-1",
      expect.stringContaining("UNTIL=20260805T085959Z"),
      { url: "u", etag: "e" },
    );
  });

  it("confirms before a span=future split discards an override, then proceeds (#38)", async () => {
    // An override on 6 August, after the 5 August cut, is what the split loses.
    const withOverride = RECURRING_ICS.replace(
      "END:VCALENDAR",
      [
        "BEGIN:VEVENT",
        "UID:evt-1",
        "RECURRENCE-ID:20260806T090000Z",
        "DTSTAMP:20260701T000000Z",
        "DTSTART:20260806T100000Z",
        "DTEND:20260806T101500Z",
        "SUMMARY:Standup moved",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    );
    const service = fakeService();
    service.getEventWithMeta.mockResolvedValue({
      event: { ...EVENT, isRecurring: true },
      meta: { url: "u", etag: "e" },
    });
    service.fetchRawCalendarObject.mockResolvedValue({ data: withOverride, url: "u", etag: "e" });
    service.createEvent.mockImplementation(async (_cal: string, _ics: string, uid: string) => ({
      ...EVENT,
      uid,
    }));

    const declined = await connect(era, service, { action: "decline" });
    const refused = await declined.client.callTool({
      name: "update_event",
      arguments: {
        calendar: "mailbox/Work",
        uid: "evt-1",
        span: "future",
        occurrenceDate: "2026-08-05T09:00:00.000Z",
        title: "Standup v2",
      },
    });
    expect(declined.elicitations).toHaveLength(1);
    expect(JSON.stringify(declined.elicitations[0])).toContain("discards 1 per-occurrence change");
    expect(refused.isError).toBe(true);
    expect(service.createEvent).not.toHaveBeenCalled();
    expect(service.updateEvent).not.toHaveBeenCalled();

    const accepted = await connect(era, service, { action: "accept", content: { confirm: true } });
    const result = await accepted.client.callTool({
      name: "update_event",
      arguments: {
        calendar: "mailbox/Work",
        uid: "evt-1",
        span: "future",
        occurrenceDate: "2026-08-05T09:00:00.000Z",
        title: "Standup v2",
      },
    });
    expect(accepted.elicitations).toHaveLength(1);
    expect(result.isError).toBeFalsy();
    expect(service.createEvent).toHaveBeenCalledTimes(1);
    expect(service.updateEvent).toHaveBeenCalledTimes(1);
  });

  it("excludes a single occurrence of a recurring event without asking", async () => {
    const service = fakeService();
    service.getEventWithMeta.mockResolvedValue({
      event: { ...EVENT, isRecurring: true },
      meta: { url: "u", etag: "e" },
    });
    const { client, elicitations } = await connect(era, service);
    const result = await client.callTool({
      name: "delete_event",
      arguments: {
        calendar: "mailbox/Work",
        uid: "evt-1",
        span: "this",
        occurrenceDate: "2026-08-02T09:00:00.000Z",
      },
    });

    expect(elicitations).toHaveLength(0);
    expect(result.isError).toBeFalsy();
    // Excluding an occurrence rewrites the object rather than deleting it.
    expect(service.updateEvent).toHaveBeenCalled();
    expect(service.deleteEvent).not.toHaveBeenCalled();
  });

  it("lets the user end a series from the occurrence instead (#41, #198)", async () => {
    const service = fakeService();
    service.getEventWithMeta.mockResolvedValue({
      event: { ...EVENT, isRecurring: true },
      meta: { url: "u", etag: "e" },
    });
    const { client, elicitations, schemas } = await connect(era, service, {
      action: "accept",
      content: { choice: "future" },
    });
    const result = await client.callTool({
      name: "delete_event",
      arguments: {
        calendar: "mailbox/Work",
        uid: "evt-1",
        span: "all",
        occurrenceDate: "2026-08-05T09:00:00.000Z",
      },
    });

    expect(elicitations).toHaveLength(1);
    const choice = (
      schemas[0] as {
        properties: Record<string, { oneOf: Array<{ const: string }>; default: string }>;
      }
    ).properties.choice;
    expect(choice.oneOf.map((o) => o.const)).toEqual(["this", "future", "all", "cancel"]);
    expect(choice.default).toBe("all");
    expect(result.isError).toBeFalsy();
    expect(service.updateEvent).toHaveBeenCalledWith(
      "mailbox/Work",
      "evt-1",
      expect.stringContaining("UNTIL=20260805T085959Z"),
      { url: "u", etag: "e" },
    );
    expect(service.deleteEvent).not.toHaveBeenCalled();
  });

  it("lets the user narrow a series delete to one occurrence (#198)", async () => {
    const service = fakeService();
    service.getEventWithMeta.mockResolvedValue({
      event: { ...EVENT, isRecurring: true },
      meta: { url: "u", etag: "e" },
    });
    const { client, elicitations } = await connect(era, service, {
      action: "accept",
      content: { choice: "this" },
    });
    const result = await client.callTool({
      name: "delete_event",
      arguments: {
        calendar: "mailbox/Work",
        uid: "evt-1",
        span: "future",
        occurrenceDate: "2026-08-05T09:00:00.000Z",
      },
    });

    expect(elicitations).toHaveLength(1);
    expect(result.isError).toBeFalsy();
    expect(service.updateEvent).toHaveBeenCalledWith(
      "mailbox/Work",
      "evt-1",
      expect.stringContaining("EXDATE"),
      { url: "u", etag: "e" },
    );
    expect(service.deleteEvent).not.toHaveBeenCalled();
  });

  it("changes nothing when the user picks Cancel (#198)", async () => {
    const service = fakeService();
    service.getEventWithMeta.mockResolvedValue({
      event: { ...EVENT, isRecurring: true },
      meta: { url: "u", etag: "e" },
    });
    const { client, elicitations } = await connect(era, service, {
      action: "accept",
      content: { choice: "cancel" },
    });
    const result = await client.callTool({
      name: "delete_event",
      arguments: {
        calendar: "mailbox/Work",
        uid: "evt-1",
        occurrenceDate: "2026-08-05T09:00:00.000Z",
      },
    });

    expect(elicitations).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(service.updateEvent).not.toHaveBeenCalled();
    expect(service.deleteEvent).not.toHaveBeenCalled();
  });

  it("still asks for span=this on a NON-recurring event", async () => {
    // No occurrence to exclude, so this is a full delete — the narrower span
    // must not bypass the gate.
    const service = fakeService();
    const { client, elicitations } = await connect(era, service);
    const result = await client.callTool({
      name: "delete_event",
      arguments: { calendar: "mailbox/Work", uid: "evt-1", span: "this" },
    });

    expect(elicitations).toHaveLength(1);
    expect(result.isError).toBeFalsy();
    expect(service.deleteEvent).toHaveBeenCalled();
  });

  it("does not delete a non-recurring event via span=this when declined", async () => {
    const service = fakeService();
    const { client, elicitations } = await connect(era, service, { action: "decline" });
    const result = await client.callTool({
      name: "delete_event",
      arguments: { calendar: "mailbox/Work", uid: "evt-1", span: "this" },
    });

    expect(elicitations).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(service.deleteEvent).not.toHaveBeenCalled();
  });
  it("creates a calendar and validates the result against its outputSchema", async () => {
    const service = fakeService();
    const { client } = await connect(era, service);
    const result = await client.callTool({
      name: "create_calendar",
      arguments: { provider: "mailbox", displayName: "Team", color: "#3B82F6" },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      status: "created",
      calendarId: "mailbox/Team",
    });
  });

  it("rejects a create with no displayName without running the handler", async () => {
    const service = fakeService();
    const { client } = await connect(era, service);
    const result = await client.callTool({
      name: "create_calendar",
      arguments: { provider: "mailbox" },
    });

    expect(result.isError).toBe(true);
    expect(service.createCalendar).not.toHaveBeenCalled();
  });

  it("passes timezone and order through update_calendar (#46)", async () => {
    const service = fakeService();
    const { client } = await connect(era, service);
    const result = await client.callTool({
      name: "update_calendar",
      arguments: { calendar: "mailbox/Work", timezone: "Europe/Berlin", order: 3 },
    });
    expect(result.isError).toBeFalsy();
    expect(service.updateCalendarMeta).toHaveBeenCalledWith("mailbox/Work", {
      displayName: undefined,
      description: undefined,
      color: undefined,
      timezone: "Europe/Berlin",
      order: 3,
    });
  });

  it("rejects a negative order before the handler runs (#46)", async () => {
    const service = fakeService();
    const { client } = await connect(era, service);
    const result = await client.callTool({
      name: "update_calendar",
      arguments: { calendar: "mailbox/Work", order: -1 },
    });
    expect(result.isError).toBe(true);
    expect(service.updateCalendarMeta).not.toHaveBeenCalled();
  });

  it("hands back the post-rename calendarId from update_calendar", async () => {
    const service = fakeService();
    const { client } = await connect(era, service);
    const result = await client.callTool({
      name: "update_calendar",
      arguments: { calendar: "mailbox/Work", displayName: "Team" },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      status: "updated",
      calendarId: "mailbox/Team",
    });
  });

  it("confirms before deleting a calendar, then deletes", async () => {
    const service = fakeService();
    const { client, elicitations } = await connect(era, service);
    const result = await client.callTool({
      name: "delete_calendar",
      arguments: { calendar: "mailbox/Work" },
    });

    expect(elicitations).toHaveLength(1);
    expect(elicitations[0]).toContain("all 214 events in it");
    expect(result.isError).toBeFalsy();
    expect(service.deleteCalendar).toHaveBeenCalledWith("mailbox/Work");
  });

  it("does not delete a calendar when the user declines", async () => {
    const service = fakeService();
    const { client, elicitations } = await connect(era, service, { action: "decline" });
    const result = await client.callTool({
      name: "delete_calendar",
      arguments: { calendar: "mailbox/Work" },
    });

    expect(elicitations).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(service.deleteCalendar).not.toHaveBeenCalled();
  });

  it("refuses to delete a calendar for a client that cannot be asked", async () => {
    const service = fakeService();
    const { client } = await connect(era, service, { action: "unsupported" });
    const result = await client.callTool({
      name: "delete_calendar",
      arguments: { calendar: "mailbox/Work" },
    });

    expect(result.isError).toBe(true);
    expect(service.deleteCalendar).not.toHaveBeenCalled();
  });
});

describe.each<Era>(["legacy", "modern"])("cal-mcp over Streamable HTTP (%s era)", (era) => {
  // Drives the shipped `createServer` factory, which over HTTP runs once per
  // request (2026-07-28) or once per session (2025) around one shared service.
  it("serves the shipped factory", async () => {
    const service = fakeService();
    const http = await serveHttp(() => createServer(service as unknown as CalDavService), {
      host: "127.0.0.1",
      port: 0,
    });
    const client = new Client(
      { name: "roundtrip-test", version: "0.0.0" },
      {
        capabilities: { elicitation: {} },
        versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" },
      },
    );
    client.setRequestHandler("elicitation/create", async () => ({
      action: "accept",
      content: { confirm: true },
    }));
    try {
      await client.connect(new StreamableHTTPClientTransport(http.url));
      expect(client.getProtocolEra()).toBe(era);
      expect(client.getServerVersion()?.name).toBe("@miguelarios/cal-mcp");
      const result = await client.callTool({ name: "list_calendars", arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(service.listCalendars).toHaveBeenCalled();
    } finally {
      await client.close();
      await http.close();
    }
  });
});
