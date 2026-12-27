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
import { registerImapResources } from "../resources/imapResources.js";
import type { ImapService } from "../services/ImapService.js";
import { EMAIL_TOOLS, type EmailServices } from "../tools/emailTools.js";

const SUMMARY = {
  uid: 1,
  messageId: "<a@test.com>",
  subject: "Hello",
  from: { name: "Ada", address: "ada@example.com" },
  to: [{ address: "me@example.com" }],
  date: "2026-07-28T10:00:00.000Z",
  flags: ["\\Seen"],
  hasAttachments: false,
};

function fakeServices(sentFolder?: string) {
  return {
    imap: {
      searchEmails: vi.fn().mockResolvedValue([SUMMARY]),
      fetchEmail: vi.fn().mockResolvedValue({
        ...SUMMARY,
        hasAttachments: true,
        inReplyTo: null,
        references: [],
        textBody: "Hello there",
        attachments: [
          { filename: "attachment-0", contentType: "text/calendar", size: 64, partId: "2" },
        ],
        calendarParts: [
          {
            partId: "2",
            contentType: "text/calendar",
            method: "REQUEST",
            filename: null,
            size: 64,
            content: "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nEND:VCALENDAR",
          },
        ],
      }),
      listFolders: vi
        .fn()
        .mockResolvedValue([{ path: "INBOX", delimiter: "/", specialUse: "\\Inbox" }]),
      getFolderStatus: vi.fn().mockResolvedValue({ total: 10, unseen: 2 }),
      fetchThread: vi.fn().mockResolvedValue({
        rootMessageId: "<a@test.com>",
        messages: [{ ...SUMMARY, folder: "INBOX" }],
      }),
      deleteEmails: vi.fn().mockResolvedValue(undefined),
      getSpecialUseFolder: vi.fn().mockResolvedValue("Drafts"),
      appendMessage: vi.fn().mockResolvedValue({ uid: 100 }),
      fetchRawSource: vi.fn().mockResolvedValue(
        Buffer.from(
          "From: me@example.com\r\nTo: ada@example.com\r\nBcc: pat@example.com\r\nSubject: Plan\r\nMessage-ID: <d1@example.com>\r\n\r\nv1",
        ),
      ),
      fetchDraft: vi.fn().mockResolvedValue({
        source: Buffer.from(
          "From: me@example.com\r\nTo: ada@example.com\r\nSubject: Plan\r\nMessage-ID: <d1@example.com>\r\n\r\nv1",
        ),
        flags: ["\\Draft", "\\Seen"],
      }),
      replaceDraft: vi.fn().mockResolvedValue({ uid: 101, previousRemoved: true, atomic: true }),
      downloadAttachment: vi.fn(
        async (_folder: string, _uid: number, _partId: string, maxBytes?: number) => {
          const meta = { filename: "report.pdf", contentType: "application/pdf", size: 4 };
          return maxBytes !== undefined && meta.size > maxBytes
            ? { ...meta, oversized: true }
            : { ...meta, oversized: false, content: Buffer.from("PDF!") };
        },
      ),
      // Overloaded on the real service: bare for resources/read, ceiling-aware
      // for the tool. The stub answers both by carrying the source either way.
      fetchRawEmail: vi.fn(async (_folder: string, _uid: number, maxBytes?: number) => {
        const source = "From: ada@example.com\r\n\r\nbody";
        return maxBytes === undefined ? source : { size: source.length, oversized: false, source };
      }),
    },
    smtp: {
      config: { smtp: { user: "me@example.com" }, autoSent: true, fromName: undefined, sentFolder },
      // Mirrors SmtpService: an allowed address passes through, otherwise the
      // account sender is used; the header is only formatted, never validated here.
      ownAddresses: vi.fn(() => ["me@example.com"]),
      resolveFromAddress: vi.fn((requested?: string) => requested?.trim() || "me@example.com"),
      formatFromHeader: vi.fn((address: string, displayName?: string) =>
        displayName ? `"${displayName}" <${address}>` : address,
      ),
      composeRawMessage: vi
        .fn()
        .mockResolvedValue(Buffer.from("Message-ID: <d2@example.com>\r\n\r\nraw")),
      sendRawMessage: vi.fn().mockResolvedValue({ messageId: "<sent@test.com>" }),
    },
  };
}

type Era = "legacy" | "modern";
/**
 * How the test client answers a confirmation. `unsupported` is not an answer
 * but a client shape: one that never declared the `elicitation` capability.
 */
type ElicitAnswer =
  | { action: "accept"; content: { confirm: boolean } }
  | { action: "decline" }
  | { action: "unsupported" };

const open = async (
  era: Era,
  services: ReturnType<typeof fakeServices>,
  answer: ElicitAnswer = { action: "accept", content: { confirm: true } },
) => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const handle = serveStdio(
    () => {
      const server = new McpServer(
        { name: "@miguelarios/email-mcp", title: "IMAP/SMTP Email", version: "0.0.0-test" },
        {
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
          },
          cacheHints: { "tools/list": TOOL_LIST_CACHE_HINT },
        },
      );
      registerTools(server, EMAIL_TOOLS, services as unknown as EmailServices);
      registerImapResources(server, services.imap as unknown as ImapService);
      return server;
    },
    { transport: serverTransport },
  );

  const elicitations: string[] = [];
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
      return elicitAnswer;
    });
  }
  await client.connect(clientTransport);

  return { client, handle, elicitations };
};

const openHandles: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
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

describe.each<Era>(["legacy", "modern"])("email-mcp over the wire (%s era)", (era) => {
  it("negotiates the expected protocol era", async () => {
    const { client } = await connect(era, fakeServices());
    expect(client.getProtocolEra()).toBe(era);
  });

  it("advertises title, annotations and outputSchema for every tool", async () => {
    const { client } = await connect(era, fakeServices());
    const { tools } = await client.listTools();

    expect(tools).toHaveLength(EMAIL_TOOLS.length);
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
    const { client } = await connect(era, fakeServices());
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
    const { client } = await connect(era, fakeServices());
    const first = (await client.listTools()).tools.map((t) => t.name);
    const second = (await client.listTools()).tools.map((t) => t.name);
    expect(second).toEqual(first);
    expect(first).toEqual(EMAIL_TOOLS.map((t) => t.name));
  });

  it("delivers a thread through the advertised get_thread outputSchema", async () => {
    const services = fakeServices();
    const { client } = await connect(era, services);
    const result = await client.callTool({ name: "get_thread", arguments: { uid: 1 } });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      rootMessageId: "<a@test.com>",
      count: 1,
    });
    // Defaults to the anchor folder plus Sent, which the stub resolves.
    expect(services.imap.fetchThread).toHaveBeenCalledWith("INBOX", 1, ["INBOX", "Drafts"]);
  });

  it("returns structuredContent matching the advertised outputSchema", async () => {
    const { client } = await connect(era, fakeServices());
    const result = await client.callTool({ name: "search_emails", arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ count: 1 });
  });

  it("delivers calendar parts through the advertised get_email outputSchema", async () => {
    const { client } = await connect(era, fakeServices());
    const result = await client.callTool({ name: "get_email", arguments: { uid: 1 } });

    // The SDK validates structuredContent against the advertised schema, so a
    // clean result proves schema and payload stayed in sync.
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      hasAttachments: boolean;
      calendarParts: Array<{ method: string | null; content?: string; partId: string }>;
    };
    expect(structured.hasAttachments).toBe(true);
    expect(structured.calendarParts).toHaveLength(1);
    expect(structured.calendarParts[0].method).toBe("REQUEST");
    expect(structured.calendarParts[0].content).toContain("BEGIN:VCALENDAR");
  });

  it("advertises both imap:// resource templates", async () => {
    const { client } = await connect(era, fakeServices());
    const { resourceTemplates } = await client.listResourceTemplates();

    expect(resourceTemplates.map((t) => t.uriTemplate).sort()).toEqual([
      "imap://{folder}/{uid}.eml",
      "imap://{folder}/{uid}/{partId}",
    ]);
  });

  it("serves an attachment's bytes through resources/read", async () => {
    const services = fakeServices();
    const { client } = await connect(era, services);

    const result = await client.readResource({ uri: "imap://INBOX/4471/2" });

    expect(services.imap.downloadAttachment).toHaveBeenCalledWith("INBOX", 4471, "2");
    expect(result.contents[0]).toMatchObject({
      uri: "imap://INBOX/4471/2",
      mimeType: "application/pdf",
      blob: Buffer.from("PDF!").toString("base64"),
    });
  });

  it("serves a message's source through resources/read", async () => {
    const services = fakeServices();
    const { client } = await connect(era, services);

    const result = await client.readResource({ uri: "imap://INBOX/4471.eml" });

    expect(services.imap.fetchRawEmail).toHaveBeenCalledWith("INBOX", 4471);
    expect(result.contents[0]).toMatchObject({ mimeType: "message/rfc822" });
  });

  it("resolves the very URI download_attachment hands back", async () => {
    // The tool result's URI is only useful if it is addressable, so the two
    // paths are asserted against each other rather than against a literal.
    const services = fakeServices();
    const { client } = await connect(era, services);

    const call = await client.callTool({
      name: "download_attachment",
      arguments: { folder: "Archive/2024", uid: 99, partId: "1.2" },
    });
    const block = (call.content as Array<{ type: string; resource: { uri: string } }>).find(
      (c) => c.type === "resource",
    );
    const read = await client.readResource({ uri: block!.resource.uri });

    expect(services.imap.downloadAttachment).toHaveBeenLastCalledWith("Archive/2024", 99, "1.2");
    expect(read.contents[0]).toMatchObject({ blob: Buffer.from("PDF!").toString("base64") });
  });

  it("fails a resources/read for a malformed uid rather than guessing", async () => {
    const services = fakeServices();
    const { client } = await connect(era, services);

    await expect(client.readResource({ uri: "imap://INBOX/not-a-uid/2" })).rejects.toThrow();
    expect(services.imap.downloadAttachment).not.toHaveBeenCalled();
  });

  it("rejects malformed arguments without running the handler", async () => {
    const services = fakeServices();
    const { client } = await connect(era, services);
    // `uid` is declared as a number.
    const result = await client.callTool({
      name: "get_email",
      arguments: { uid: "not-a-number" },
    });

    expect(result.isError).toBe(true);
    expect(services.imap.fetchEmail).not.toHaveBeenCalled();
  });

  it("returns an attachment as a binary resource, with the bytes only there", async () => {
    const { client } = await connect(era, fakeServices());
    const result = await client.callTool({
      name: "download_attachment",
      arguments: { uid: 1, partId: "2" },
    });

    expect(result.isError).toBeFalsy();
    const [block] = result.content as Array<{
      type: string;
      resource: { mimeType: string; blob: string };
    }>;
    expect(block.type).toBe("resource");
    expect(block.resource.mimeType).toBe("application/pdf");
    expect(Buffer.from(block.resource.blob, "base64").toString()).toBe("PDF!");
    // Metadata only — repeating the base64 here would double the response.
    // `uri` addresses the same bytes for a client that would rather fetch them
    // itself; `embedded` says they did fit under the inline ceiling.
    expect(result.structuredContent).toEqual({
      filename: "report.pdf",
      contentType: "application/pdf",
      size: 4,
      uri: "imap://INBOX/1/2",
      embedded: true,
    });
  });

  it("returns raw source as a message/rfc822 resource, with metadata-only structured output", async () => {
    const { client } = await connect(era, fakeServices());
    const result = await client.callTool({
      name: "get_email_raw",
      arguments: { uid: 1 },
    });

    expect(result.isError).toBeFalsy();
    const [block] = result.content as Array<{
      type: string;
      resource: { mimeType: string; text: string };
    }>;
    expect(block.type).toBe("resource");
    expect(block.resource.mimeType).toBe("message/rfc822");
    expect(block.resource.text).toContain("ada@example.com");
    expect(result.structuredContent).toEqual({
      uid: 1,
      folder: "INBOX",
      size: 29,
      uri: "imap://INBOX/1.eml",
      embedded: true,
    });
  });

  it("links an oversized attachment instead of embedding it, and the link resolves", async () => {
    // The whole point of the ceiling: the bytes leave the tool result, but stay
    // one resources/read away. Asserted as one flow rather than two tests,
    // because a link that does not resolve is worse than no ceiling at all.
    const previous = process.env.EMAIL_MAX_INLINE_BYTES;
    process.env.EMAIL_MAX_INLINE_BYTES = "0";
    try {
      const { client } = await connect(era, fakeServices());
      const result = await client.callTool({
        name: "download_attachment",
        arguments: { uid: 1, partId: "2" },
      });

      expect(result.isError).toBeFalsy();
      const blocks = result.content as Array<Record<string, unknown>>;
      expect(blocks.some((b) => b.type === "resource")).toBe(false);

      // `name` and `size` are asserted here rather than only in the unit test:
      // they are optional in the SDK's schema, so this is what proves they
      // survive serialization instead of being quietly stripped.
      const link = blocks.find((b) => b.type === "resource_link") as { uri: string };
      expect(link).toMatchObject({
        uri: "imap://INBOX/1/2",
        name: "report.pdf",
        mimeType: "application/pdf",
        size: 4,
      });
      expect(result.structuredContent).toMatchObject({ embedded: false });

      const read = await client.readResource({ uri: link.uri });
      expect(read.contents[0]).toMatchObject({ blob: Buffer.from("PDF!").toString("base64") });
    } finally {
      if (previous === undefined) delete process.env.EMAIL_MAX_INLINE_BYTES;
      else process.env.EMAIL_MAX_INLINE_BYTES = previous;
    }
  });

  it("answers a bulk dry run through the advertised outputSchema, writing nothing", async () => {
    const services = fakeServices();
    const imap = services.imap as Record<string, unknown>;
    imap.matchEmails = vi.fn().mockResolvedValue({ uids: [1, 2, 3], sample: [SUMMARY] });
    imap.markEmails = vi.fn();
    const { client } = await connect(era, services);
    const result = await client.callTool({
      name: "mark_email",
      arguments: { query: { from: "ada@example.com" }, flags: ["\\Seen"], dryRun: true },
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      status: "dry_run",
      folder: "INBOX",
      matched: 3,
      sample: [SUMMARY],
      wouldConfirm: false,
    });
    expect(imap.markEmails).not.toHaveBeenCalled();
  });

  it("rejects a query filter search_emails does not know", async () => {
    const services = fakeServices();
    const imap = services.imap as Record<string, unknown>;
    imap.matchEmails = vi.fn().mockResolvedValue({ uids: [1], sample: [] });
    imap.moveEmails = vi.fn();
    const { client } = await connect(era, services);
    const result = await client
      .callTool({
        name: "move_email",
        arguments: { query: { sender: "ada@example.com" }, destination: "Later" },
      })
      .catch((error: Error) => ({ isError: true, thrown: error.message }));
    expect(result.isError).toBe(true);
    expect(imap.matchEmails).not.toHaveBeenCalled();
    expect(imap.moveEmails).not.toHaveBeenCalled();
  });

  it("confirms a large bulk move with the count, then moves", async () => {
    const services = fakeServices();
    const imap = services.imap as Record<string, unknown>;
    const uids = Array.from({ length: 80 }, (_, i) => i + 1);
    imap.matchEmails = vi.fn().mockResolvedValue({ uids, sample: [] });
    imap.moveEmails = vi.fn().mockResolvedValue(undefined);
    const { client, elicitations } = await connect(era, services);
    const result = await client.callTool({
      name: "move_email",
      arguments: { query: { from: "news@shop.test" }, destination: "Later" },
    });

    expect(elicitations).toHaveLength(1);
    expect(elicitations[0]).toContain("80 emails");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: "moved", count: 80 });
    expect(imap.moveEmails).toHaveBeenCalledWith("INBOX", uids, "Later");
  });

  it("confirms before sending, then sends", async () => {
    const services = fakeServices();
    const { client, elicitations } = await connect(era, services);
    const result = await client.callTool({
      name: "send_email",
      arguments: { to: ["r@test.com"], subject: "Hi", text: "Hello" },
    });

    expect(elicitations).toHaveLength(1);
    expect(elicitations[0]).toContain("r@test.com");
    expect(result.isError).toBeFalsy();
    expect(services.smtp.sendRawMessage).toHaveBeenCalled();
  });

  const sharedSent = "Shared/sales@example.com/Sent";
  const send = {
    name: "send_email",
    arguments: { to: ["ada@example.com"], subject: "Hi", text: "Hello" },
  };

  it.each([
    send,
    {
      name: "forward_email",
      arguments: { uid: 1, to: ["ada@example.com"], includeAttachments: false },
    },
    { name: "send_draft", arguments: { uid: 1, folder: "Drafts" } },
  ])("files $name in the configured mailbox", async (input) => {
    const services = fakeServices(sharedSent);
    services.smtp.config.autoSent = false;
    const { client } = await connect(era, services);
    const result = await client.callTool(input);

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      status: "sent",
      messageId: "<sent@test.com>",
      folder: sharedSent,
      archiveStatus: "saved",
    });
    expect(services.smtp.sendRawMessage).toHaveBeenCalledTimes(1);
    expect(services.imap.getSpecialUseFolder).not.toHaveBeenCalled();
    expect(services.imap.appendMessage).toHaveBeenCalledExactlyOnceWith(
      sharedSent,
      expect.any(Buffer),
      [],
    );
    if (input.name === "send_draft") {
      const archived = services.imap.appendMessage.mock.calls[0][1] as Buffer;
      const transmitted = services.smtp.sendRawMessage.mock.calls[0][0] as Buffer;
      expect(archived.toString()).toContain("Bcc: pat@example.com");
      expect(transmitted.toString()).not.toContain("Bcc:");
    }
  });

  it("preserves automatic Sent discovery when no folder is configured", async () => {
    const services = fakeServices();
    services.smtp.config.autoSent = false;
    services.imap.getSpecialUseFolder.mockResolvedValue("Sent Items");
    const { client } = await connect(era, services);
    const result = await client.callTool(send);
    expect(result.structuredContent).toMatchObject({ folder: "Sent Items", archiveStatus: "saved" });
    expect(services.imap.getSpecialUseFolder).toHaveBeenCalledWith("\\Sent");
    expect(services.imap.appendMessage).toHaveBeenCalledExactlyOnceWith(
      "Sent Items",
      expect.any(Buffer),
      ["\\Seen"],
    );
  });

  it("skips APPEND with SMTP_AUTO_SENT even if a folder is configured", async () => {
    const services = fakeServices(sharedSent);
    const { client } = await connect(era, services);
    const result = await client.callTool(send);
    expect(result.structuredContent).toEqual({
      status: "sent",
      messageId: "<sent@test.com>",
      folder: "Sent",
    });
    expect(services.imap.appendMessage).not.toHaveBeenCalled();
  });

  it.each(["false response", "rejection"])("reports an unconfirmed copy after %s", async (failure) => {
    const services = fakeServices(sharedSent);
    services.smtp.config.autoSent = false;
    if (failure === "rejection") {
      services.imap.appendMessage.mockRejectedValue(new Error("Permission denied"));
    } else {
      services.imap.appendMessage.mockResolvedValue({ uid: 0, acknowledged: false });
    }
    const { client } = await connect(era, services);
    const result = await client.callTool(send);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      status: "sent",
      messageId: "<sent@test.com>",
      folder: sharedSent,
      archiveStatus: "unconfirmed",
    });
    expect(services.smtp.sendRawMessage).toHaveBeenCalledTimes(1);
    expect(services.imap.appendMessage).toHaveBeenCalledTimes(1);
    expect(services.imap.getSpecialUseFolder).not.toHaveBeenCalled();
  });

  it("accepts a reply-all with no explicit recipients, and names them when asking", async () => {
    const services = fakeServices();
    services.imap.fetchEmail = vi.fn().mockResolvedValue({
      ...SUMMARY,
      from: { address: "ada@example.com" },
      to: [{ address: "me@example.com" }, { address: "bob@example.com" }],
      cc: [{ address: "cara@example.com" }],
      inReplyTo: null,
      references: [],
      attachments: [],
    });

    const { client, elicitations } = await connect(era, services);
    // `to` is deliberately absent: the SDK validates arguments against the
    // advertised inputSchema, so this call only reaches the handler because
    // the schema no longer marks it required.
    const result = await client.callTool({
      name: "send_email",
      arguments: { replyToUid: 1, replyAll: true, text: "Sounds good" },
    });

    expect(result.isError).toBeFalsy();
    expect(elicitations[0]).toContain("ada@example.com");
    expect(elicitations[0]).toContain("cara@example.com");
    expect(elicitations[0]).not.toContain("me@example.com");
    expect(services.smtp.composeRawMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        to: ["ada@example.com", "bob@example.com"],
        cc: ["cara@example.com"],
        subject: "Re: Hello",
      }),
    );
  });

  it("accepts a plain reply with no recipients, and addresses it to the sender", async () => {
    const services = fakeServices();
    services.imap.fetchEmail = vi.fn().mockResolvedValue({
      ...SUMMARY,
      from: { address: "ada@example.com" },
      to: [{ address: "me@example.com" }, { address: "bob@example.com" }],
      inReplyTo: null,
      references: [],
      attachments: [],
    });

    const { client, elicitations } = await connect(era, services);
    const result = await client.callTool({
      name: "send_email",
      arguments: { replyToUid: 1, text: "Thanks!" },
    });

    expect(result.isError).toBeFalsy();
    expect(elicitations[0]).toContain("ada@example.com");
    expect(elicitations[0]).not.toContain("bob@example.com");
    expect(services.smtp.composeRawMessage).toHaveBeenCalledWith(
      expect.objectContaining({ to: ["ada@example.com"], subject: "Re: Hello" }),
    );
  });

  it("quotes the original when replying, without being asked to", async () => {
    const services = fakeServices();
    const { client } = await connect(era, services);
    const result = await client.callTool({
      name: "send_email",
      arguments: { to: ["ada@example.com"], replyToUid: 1, text: "Thanks!" },
    });

    expect(result.isError).toBeFalsy();
    const [composed] = (services.smtp.composeRawMessage as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(composed.text).toContain("Ada <ada@example.com> wrote:");
    expect(composed.text).toContain("> Hello there");
  });

  it("fails with an actionable error when the client cannot be asked", async () => {
    const services = fakeServices();
    const { client, elicitations } = await connect(era, services, { action: "unsupported" });
    const result = await client.callTool({
      name: "send_email",
      arguments: { to: ["r@test.com"], subject: "Hi", text: "Hello" },
    });

    expect(elicitations).toHaveLength(0);
    expect(result.isError).toBe(true);
    const [block] = result.content as Array<{ text: string }>;
    expect(JSON.parse(block.text).error).toBe("CONFIRMATION_UNSUPPORTED");
    expect(block.text).toContain("PIM_MCP_CONFIRM=off");
    expect(services.smtp.sendRawMessage).not.toHaveBeenCalled();
  });

  it("does not send when the user declines", async () => {
    const services = fakeServices();
    const { client, elicitations } = await connect(era, services, { action: "decline" });
    const result = await client.callTool({
      name: "send_email",
      arguments: { to: ["r@test.com"], subject: "Hi", text: "Hello" },
    });

    expect(elicitations).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(services.smtp.sendRawMessage).not.toHaveBeenCalled();
  });

  it("saves a draft without asking", async () => {
    const services = fakeServices();
    const { client, elicitations } = await connect(era, services);
    const result = await client.callTool({
      name: "send_email",
      arguments: { to: ["r@test.com"], subject: "Hi", text: "Hello", saveToDrafts: true },
    });

    expect(elicitations).toHaveLength(0);
    expect(result.isError).toBeFalsy();
    expect(services.smtp.sendRawMessage).not.toHaveBeenCalled();
  });

  it("updates a draft without asking, through the advertised outputSchema", async () => {
    const services = fakeServices();
    const { client, elicitations } = await connect(era, services);
    const result = await client.callTool({
      name: "update_draft",
      arguments: { uid: 7, subject: "Plan v2", text: "v2" },
    });

    expect(elicitations).toHaveLength(0);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      status: "updated",
      uid: 101,
      folder: "Drafts",
      messageId: "<d2@example.com>",
      previousUid: 7,
      previousRemoved: true,
    });
    expect(services.imap.replaceDraft).toHaveBeenCalledWith(
      "Drafts",
      7,
      expect.any(Buffer),
      ["\\Draft", "\\Seen"],
      "<d2@example.com>",
    );
    expect(services.smtp.sendRawMessage).not.toHaveBeenCalled();
  });

  it("rejects an update_draft with no uid without running the handler", async () => {
    const services = fakeServices();
    const { client } = await connect(era, services);
    const result = await client.callTool({ name: "update_draft", arguments: { text: "v2" } });

    expect(result.isError).toBe(true);
    expect(services.imap.fetchDraft).not.toHaveBeenCalled();
  });

  it("moves to Trash without asking, but confirms a permanent delete", async () => {
    const services = fakeServices();
    const { client, elicitations } = await connect(era, services);

    await client.callTool({ name: "delete_email", arguments: { uids: [1] } });
    expect(elicitations).toHaveLength(0);

    await client.callTool({ name: "delete_email", arguments: { uids: [1], permanent: true } });
    expect(elicitations).toHaveLength(1);
  });
});

describe.each<Era>(["legacy", "modern"])("email-mcp over Streamable HTTP (%s era)", (era) => {
  // Drives the shipped `createServer` factory, which over HTTP runs once per
  // request (2026-07-28) or once per session (2025) around one shared service.
  it("serves the shipped factory", async () => {
    const service = fakeServices();
    const http = await serveHttp(() => createServer(service as unknown as EmailServices), {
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
      expect(client.getServerVersion()?.name).toBe("@miguelarios/email-mcp");
      const result = await client.callTool({ name: "search_emails", arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(service.imap.searchEmails).toHaveBeenCalled();
    } finally {
      await client.close();
      await http.close();
    }
  });
});
