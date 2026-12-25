import { beforeEach, describe, expect, it, vi } from "vitest";
import { type BodyPartNode, FIRST_SLICE_BYTES, ImapService } from "../services/ImapService.js";

const mockFetchOne = vi.fn();

vi.mock("imapflow", () => ({
  ImapFlow: vi.fn().mockImplementation(() => ({
    connect: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
    fetchOne: mockFetchOne,
  })),
}));

const BIG = 400 * 1024;

/** One MIME part: its bytes, and the node an IMAP server describes it with. */
interface Part {
  header: string;
  body: string;
  node: BodyPartNode;
  children?: Part[];
}

function leaf(
  type: string,
  body: string,
  { disposition, filename, id }: { disposition?: string; filename?: string; id?: string } = {},
): Part {
  const header = [
    `Content-Type: ${type}; charset=utf-8`,
    ...(disposition
      ? [`Content-Disposition: ${disposition}${filename ? `; filename="${filename}"` : ""}`]
      : []),
    ...(id ? [`Content-ID: ${id}`] : []),
    "",
    "",
  ].join("\r\n");
  const dispositionParameters = filename ? { filename } : undefined;
  const node = { type, size: body.length, disposition, dispositionParameters, id };
  return { header, body, node };
}

function multipart(
  subtype: string,
  boundary: string,
  children: Part[],
  { preamble = "", closing = `\r\n--${boundary}--\r\n` } = {},
): Part {
  return {
    header: `Content-Type: multipart/${subtype}; boundary="${boundary}"\r\n\r\n`,
    body: `${preamble}--${boundary}\r\n${children
      .map((c) => c.header + c.body)
      .join(`\r\n--${boundary}\r\n`)}${closing}`,
    node: {
      type: `multipart/${subtype}`,
      parameters: { boundary },
      childNodes: children.map((c) => c.node),
    },
    children,
  };
}

const text = (body: string) => leaf("text/plain", body);
const html = (body: string) => leaf("text/html", body);
const pdf = (size = BIG, filename = "a.pdf") =>
  leaf("application/pdf", "A".repeat(size), { disposition: "attachment", filename });
const image = (id: string, size = BIG) =>
  leaf("image/png", "A".repeat(size), { disposition: "inline", id: `<${id}>` });

/** Bytes sent per FETCH since `serve` last set a message up. */
let sent: number[] = [];

/** Serves one message as an IMAP server would, partial fetches included. */
function serve(root: Part, { partial = true, size }: { partial?: boolean; size?: number } = {}) {
  const source = Buffer.from(
    `From: a@example.com\r\nSubject: Report\r\nMIME-Version: 1.0\r\n${root.header}${root.body}`,
  );
  const sections = new Map<string, Buffer>();
  const number = (part: Part, path: string) => {
    if (path) {
      part.node.part = path;
      sections.set(`${path}.mime`, Buffer.from(part.header));
      sections.set(path, Buffer.from(part.body));
    }
    part.children?.forEach((child, i) => number(child, path ? `${path}.${i + 1}` : `${i + 1}`));
  };
  number(root, "");

  sent = [];
  const cut = (bytes: Buffer | undefined, range: { start?: number; maxLength?: number }) =>
    partial && range.maxLength
      ? bytes?.subarray(range.start ?? 0, (range.start ?? 0) + range.maxLength)
      : bytes;
  mockFetchOne.mockImplementation(async (_uid: string, query: any) => {
    const reply: any = {
      size: size ?? source.length,
      flags: new Set(),
      bodyStructure: root.node,
      bodyParts: new Map(),
    };
    if (query.source) reply.source = cut(source, query.source);
    for (const item of query.bodyParts ?? []) {
      const key = item.key ?? item;
      reply.bodyParts.set(key, cut(sections.get(key), item));
    }
    sent.push(
      [reply.source, ...reply.bodyParts.values()].reduce((n, b) => n + (b?.length ?? 0), 0),
    );
    return reply;
  });
}

const service = new ImapService({
  imap: { host: "h", port: 993, secure: true, user: "u", pass: "p" },
  smtp: { host: "h", port: 465, secure: true, user: "u", pass: "p" },
} as any);

/** The email as read now, after checking that reading the whole message gives the same one. */
async function readBothWays(root: Part, options?: { inlineImages?: boolean }) {
  serve(root, { partial: false });
  const whole = await service.fetchEmail("INBOX", 1, options);
  serve(root);
  const email = await service.fetchEmail("INBOX", 1, options);
  expect(email).toEqual(whole);
  return email;
}

const total = () => sent.reduce((a, b) => a + b, 0);

describe("fetchEmail on a large message", () => {
  beforeEach(() => {
    mockFetchOne.mockReset();
  });

  it("reads a message that fits the first slice in one round trip", async () => {
    await readBothWays(multipart("mixed", "M", [text("hello"), pdf(1000)]));
    expect(sent).toHaveLength(1);
  });

  it("leaves a trailing attachment on the server, in one round trip", async () => {
    const email = await readBothWays(
      multipart("mixed", "M", [
        multipart("alternative", "A", [text("hello"), html("<p>hello</p>")]),
        pdf(),
      ]),
    );
    expect(email.textBody).toBe("hello");
    expect(email.attachments).toEqual([
      { filename: "a.pdf", contentType: "application/pdf", size: BIG, partId: "2" },
    ]);
    expect(sent).toEqual([FIRST_SLICE_BYTES]);
  });

  it("reads only the text and calendar parts that follow an attachment", async () => {
    const ics = "BEGIN:VCALENDAR\r\nEND:VCALENDAR";
    const email = await readBothWays(
      multipart(
        "mixed",
        "M",
        [
          text("first"),
          pdf(),
          multipart("alternative", "A", [text("second"), html("<p>second</p>")]),
          pdf(BIG, "b.pdf"),
          leaf("text/calendar", ics),
        ],
        { preamble: "This is a multi-part message in MIME format.\r\n" },
      ),
    );
    expect(email.textBody).toContain("second");
    expect(email.calendarParts?.[0].content).toBe(ics);
    expect(sent).toHaveLength(2);
    expect(total()).toBeLessThan(FIRST_SLICE_BYTES + 2000);
  });

  it("reads on in a body that is longer than the first slice", async () => {
    const long = `<p>${"word ".repeat(80_000)}</p>`;
    const email = await readBothWays(multipart("mixed", "M", [html(long), pdf()]));
    expect(email.htmlBody).toBe(long);
    expect(total()).toBeLessThan(long.length + 2000);
  });

  it("leaves a non-text message with a single part on the server", async () => {
    await readBothWays(pdf());
    expect(sent).toHaveLength(1);
  });

  it("skips a text part marked as an attachment, but not one shown inline", async () => {
    const log = "line\r\n".repeat(80_000);
    const attached = leaf("text/plain", log, { disposition: "attachment" });
    expect((await readBothWays(multipart("mixed", "M", [text("hi"), attached]))).textBody).toBe(
      "hi",
    );
    expect(sent).toHaveLength(1);

    const inline = leaf("text/plain", log, { disposition: "inline", filename: "log.txt" });
    const email = await readBothWays(multipart("mixed", "M", [text("hi"), inline]));
    expect(email.textBody?.length).toBeGreaterThan(400_000);
  });

  describe("images embedded by Content-ID", () => {
    const embedded = (body: string) =>
      multipart("related", "R", [html(body), image("one", 1000), image("two"), pdf()]);

    it("reads them for the HTML, and still skips other attachments", async () => {
      const email = await readBothWays(embedded('<img src="cid:one"><img src="cid:two">'));
      expect(email.htmlBody?.length).toBeGreaterThan(BIG);
      expect(total()).toBeLessThan(BIG + 5000);
    });

    it("leaves them when the caller drops them", async () => {
      const root = embedded('<p>hi</p><img src="cid:one"><img src="cid:two">');
      serve(root);
      const email = await service.fetchEmail("INBOX", 1, { inlineImages: false });
      expect(email.htmlBody).toContain("<p>hi</p>");
      expect(total()).toBeLessThan(FIRST_SLICE_BYTES + 2000);
    });

    it("reads them when the body also shows the reference as text", async () => {
      await readBothWays(embedded("<p>see cid:two above</p>"), { inlineImages: false });
      expect(total()).toBeGreaterThan(BIG);
    });
  });

  describe("reads the message whole when", () => {
    const attached = () => [text("hello"), pdf(), text("bye")];
    const lying = (part: Part, header: string): Part => ({ ...part, header });

    it.each<[string, () => Part]>([
      ["there is nothing to leave out", () => text("word ".repeat(80_000))],
      [
        "the headers alone exceed the first slice",
        () => {
          const root = multipart("mixed", "M", attached());
          return lying(root, `X-Pad: ${"x".repeat(FIRST_SLICE_BYTES)}\r\n${root.header}`);
        },
      ],
      [
        "a multipart before the attachment is never closed",
        () =>
          multipart("mixed", "M", [
            multipart("alternative", "A", [text("a"), html("b")], { closing: "" }),
            pdf(),
          ]),
      ],
      [
        "a multipart after the attachment is never closed",
        () =>
          multipart("mixed", "M", [
            pdf(),
            multipart("mixed", "A", [text("a"), pdf()], { closing: "" }),
            multipart("mixed", "B", [text("c")], { preamble: "Some preamble\r\n" }),
          ]),
      ],
      [
        "a boundary line carries trailing spaces",
        () => {
          const root = multipart("mixed", "M", attached());
          return { ...root, body: root.body.replaceAll("--M\r\n", "--M  \r\n") };
        },
      ],
      [
        "one boundary is the start of another",
        () => multipart("mixed", "M", [multipart("mixed", "M2", [text("a")]), pdf()]),
      ],
      [
        "a skipped part declares its type twice",
        () =>
          multipart("mixed", "M", [
            text("a"),
            lying(pdf(), "Content-Type: text/plain\r\nContent-Type: application/pdf\r\n\r\n"),
          ]),
      ],
      [
        "a part after the attachment is not what the server says",
        () => multipart("mixed", "M", [pdf(), lying(pdf(), "Content-Type: text/plain\r\n\r\n")]),
      ],
    ])("%s", async (_name, build) => {
      const root = build();
      await readBothWays(root);
      // The rest of the source follows the first slice, so no byte is read twice.
      const whole = mockFetchOne.mock.calls.at(-1)?.[1];
      expect(whole.source.start).toBe(FIRST_SLICE_BYTES);
    });

    it("the server's sizes do not add up", async () => {
      const root = multipart("mixed", "M", attached());
      serve(root, { size: BIG });
      const email = await service.fetchEmail("INBOX", 1);
      expect(email.textBody).toBe("hello\nbye");
      expect(total()).toBeGreaterThan(BIG);
    });

    it("the server does not return a part it was asked for", async () => {
      const root = multipart("mixed", "M", attached());
      serve(root);
      const answer = mockFetchOne.getMockImplementation();
      mockFetchOne.mockImplementation(async (uid, query) => {
        const reply = await answer?.(uid, query);
        reply.bodyParts.delete("3");
        return reply;
      });
      expect((await service.fetchEmail("INBOX", 1)).textBody).toBe("hello\nbye");
    });
  });

  it.each([
    ["reads the message whole when the server refuses to give out parts", "NO"],
    ["passes on a connection lost while reading parts", undefined],
  ])("%s", async (_name, responseStatus) => {
    serve(multipart("mixed", "M", [text("hello"), pdf(), text("bye")]));
    const answer = mockFetchOne.getMockImplementation();
    mockFetchOne.mockImplementation(async (uid, query) => {
      if (query.bodyParts) throw Object.assign(new Error("failed"), { responseStatus });
      return answer?.(uid, query);
    });
    const email = service.fetchEmail("INBOX", 1);
    if (responseStatus) expect((await email).textBody).toBe("hello\nbye");
    else await expect(email).rejects.toThrow("failed");
  });

  it("reports a message that disappears between the two reads as not found", async () => {
    serve(text("word ".repeat(80_000)));
    const answer = mockFetchOne.getMockImplementation();
    mockFetchOne.mockReset();
    mockFetchOne.mockImplementationOnce(answer as any).mockResolvedValueOnce(false);
    await expect(service.fetchEmail("INBOX", 1)).rejects.toMatchObject({ code: "EMAIL_NOT_FOUND" });
  });
});
