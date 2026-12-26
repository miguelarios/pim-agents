import { beforeEach, describe, expect, it, vi } from "vitest";
import { type BodyPartNode, FIRST_SLICE_BYTES, ImapService } from "../services/ImapService.js";

const mockFetchOne = vi.fn();

vi.mock("imapflow", () => ({
  ImapFlow: vi.fn().mockImplementation(() => ({
    on: vi.fn(),
    connect: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
    usable: true,
    getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
    fetchOne: mockFetchOne,
  })),
}));

const BIG = 600 * 1024;

/** One MIME part: its bytes, and the node an IMAP server describes it with. */
interface Part {
  header: string;
  body: string;
  node: BodyPartNode;
  children?: Part[];
}

interface LeafOptions {
  disposition?: string;
  filename?: string;
  id?: string;
  encoding?: string;
  charset?: string;
}

function leaf(type: string, body: string, options: LeafOptions = {}): Part {
  const { disposition, filename, id, encoding = "7bit", charset } = options;
  const header = [
    `Content-Type: ${type}${charset ? `; charset=${charset}` : ""}`,
    `Content-Transfer-Encoding: ${encoding}`,
    ...(disposition
      ? [`Content-Disposition: ${disposition}${filename ? `; filename="${filename}"` : ""}`]
      : []),
    ...(id ? [`Content-ID: ${id}`] : []),
    "",
    "",
  ].join("\r\n");
  const dispositionParameters = filename ? { filename } : undefined;
  const size = Buffer.byteLength(body);
  return { header, body, node: { type, size, encoding, disposition, dispositionParameters, id } };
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

const text = (body: string, options?: LeafOptions) => leaf("text/plain", body, options);
const html = (body: string) => leaf("text/html", body);
const base64 = (size: number) => `${"QUJD".repeat(19)}\r\n`.repeat(Math.ceil(size / 78));
const pdf = (size = BIG, options: LeafOptions = {}) =>
  leaf("application/pdf", base64(size), {
    disposition: "attachment",
    filename: "a.pdf",
    encoding: "base64",
    ...options,
  });
const image = (id: string, size = BIG) =>
  leaf("image/png", base64(size), { disposition: "inline", id: `<${id}>`, encoding: "base64" });
const mixed = (...children: Part[]) => multipart("mixed", "M", children);
/** The same part, with bytes the server's description does not mention. */
const lying = (part: Part, change: Partial<Part>): Part => ({ ...part, ...change });

type Query = {
  source?: true | { start: number; maxLength: number };
  bodyParts?: string[];
};
type Reply = {
  size?: number;
  flags: Set<string>;
  bodyStructure: BodyPartNode;
  source?: Buffer;
  bodyParts: Map<string, Buffer>;
};
type Alter = (reply: Reply, query: Query) => void;

/** Bytes sent per FETCH since `serve` last set a message up. */
let sent: number[] = [];

/** Serves one message as an IMAP server would, with `alter` to make it misbehave. */
function serve(root: Part, alter: Alter = () => {}) {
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
  mockFetchOne.mockImplementation(async (_uid: string, query: Query) => {
    const reply: Reply = {
      size: source.length,
      flags: new Set(),
      bodyStructure: root.node,
      bodyParts: new Map(),
    };
    if (query.source === true) reply.source = source;
    else if (query.source) {
      const { start, maxLength } = query.source;
      reply.source = source.subarray(start, start + maxLength);
    }
    for (const key of query.bodyParts ?? []) {
      const bytes = sections.get(key);
      if (bytes) reply.bodyParts.set(key, bytes);
    }
    alter(reply, query);
    sent.push(
      [reply.source, ...reply.bodyParts.values()].reduce((n, b) => n + (b?.length ?? 0), 0),
    );
    return reply;
  });
  return source;
}

const service = new ImapService({
  imap: { host: "h", port: 993, secure: true, user: "u", pass: "p" },
  smtp: { host: "h", port: 465, secure: true, user: "u", pass: "p" },
} as any);

/** The email as read now, after checking that reading the whole message gives the same one. */
async function readBothWays(root: Part, alter?: Alter) {
  // A server that ignores the range sends everything, which is then parsed as is.
  const source = serve(root, (reply) => {
    reply.source = source;
  });
  const whole = await service.fetchEmail("INBOX", 1);
  expect(sent).toHaveLength(1);
  serve(root, alter);
  const email = await service.fetchEmail("INBOX", 1);
  expect(email).toEqual(whole);
  return email;
}

const total = () => sent.reduce((a, b) => a + b, 0);
const wholeReads = () =>
  mockFetchOne.mock.calls.filter(([, query]) => query.source === true).length;

describe("fetchEmail on a large message", () => {
  beforeEach(() => {
    mockFetchOne.mockReset();
  });

  it("reads a message that fits the first slice in one round trip", async () => {
    await readBothWays(mixed(text("hello"), pdf(1000)));
    expect(sent).toHaveLength(1);
  });

  it("leaves a last attachment on the server, in one round trip", async () => {
    const email = await readBothWays(
      mixed(multipart("alternative", "A", [text("hello"), html("<p>hello</p>")]), pdf()),
    );
    expect(email.textBody).toBe("hello");
    expect(email.htmlBody).toBe("<p>hello</p>");
    expect(email.attachments).toEqual([
      { filename: "a.pdf", contentType: "application/pdf", size: base64(BIG).length, partId: "2" },
    ]);
    expect(sent).toEqual([FIRST_SLICE_BYTES]);
  });

  it.each([
    ["no line break", ""],
    ["a blank line", "\r\n\r\n"],
  ])("takes %s after the last boundary", async (_name, ending) => {
    const closing = `\r\n--M--${ending}`;
    await readBothWays(multipart("mixed", "M", [text("hello"), pdf()], { closing }));
    expect(sent).toHaveLength(1);
    await readBothWays(multipart("mixed", "M", [text("a"), pdf(), text("b")], { closing }));
    expect(sent).toHaveLength(2);
    expect(wholeReads()).toBe(0);
  });

  it("reads only headers and short texts after the first attachment left out", async () => {
    const email = await readBothWays(
      multipart(
        "mixed",
        "M",
        [text("first"), pdf(2000), text("second"), pdf(), text("third"), pdf(), html("<p>4</p>")],
        { preamble: "This is a multi-part message in MIME format.\r\n" },
      ),
    );
    expect(email.textBody).toBe("first\nsecond\nthird\n4");
    expect(email.attachments.map((a) => a.partId)).toEqual(["2", "4", "6"]);
    expect(sent).toHaveLength(2);
    expect(total()).toBeLessThan(FIRST_SLICE_BYTES + 1000);
  });

  it("keeps the declared charset of a text after an attachment", async () => {
    const encoded = { charset: "iso-8859-1", encoding: "quoted-printable" };
    const email = await readBothWays(mixed(text("a"), pdf(), text("caf=E9", encoded)));
    expect(email.textBody).toBe("a\ncafé");
    expect(wholeReads()).toBe(0);
  });

  it("embeds the images of the body, and still leaves an attachment out", async () => {
    const body = multipart("related", "R", [html('<img src="cid:logo">'), image("logo", 5000)]);
    const email = await readBothWays(mixed(body, pdf()));
    expect(email.htmlBody).toContain("data:image/png;base64,QUJD");
    expect(sent).toHaveLength(1);
  });

  describe("reads the message whole when", () => {
    const attached = () => mixed(text("hello"), pdf(), text("bye"));
    const retyped = (header: string) => lying(pdf(), { header });
    const rewrite = (root: Part, from: string, to: string) => {
      const at = root.body.lastIndexOf(from);
      const body = root.body.slice(0, at) + to + root.body.slice(at + from.length);
      return lying(root, { body });
    };

    it.each<[string, () => Part]>([
      ["it is one long text", () => text("word ".repeat(150_000))],
      ["it is a single attachment", () => pdf()],
      ["its body is longer than the slice", () => mixed(text("word ".repeat(150_000)), pdf())],
      ["a later text is long", () => mixed(text("a"), pdf(), text("word ".repeat(20_000)))],
      ["a text runs past the slice", () => mixed(text("a"), pdf(520_000), text("b ".repeat(9000)))],
      [
        "it is signed",
        () =>
          multipart("signed", "S", [
            mixed(text("a"), pdf()),
            leaf("application/pkcs7-signature", base64(4000), { encoding: "base64" }),
          ]),
      ],
      [
        "it is encrypted",
        () =>
          multipart("encrypted", "E", [
            leaf("application/pgp-encrypted", "Version: 1"),
            leaf("application/octet-stream", base64(BIG)),
          ]),
      ],
      [
        "a message is attached",
        () => mixed(text("a"), leaf("message/rfc822", "Subject: x\r\n\r\nhi"), pdf()),
      ],
      ["a calendar part is attached", () => mixed(text("a"), pdf(), leaf("text/calendar", "x"))],
      [
        "an attachment is uuencoded",
        () => mixed(text("a"), pdf(BIG, { encoding: "x-uuencode" }), text("b")),
      ],
      ["an image left out belongs in the HTML", () => mixed(html('<img src="cid:q">'), image("q"))],
      [
        "an image left out belongs in the HTML, under an endless Content-ID",
        () => mixed(html(`<img src="cid:${"q".repeat(256)}zz">`), image("q".repeat(256))),
      ],
      [
        "the headers alone exceed the first slice",
        () => {
          const root = attached();
          const header = `X-Pad: ${"x".repeat(FIRST_SLICE_BYTES)}\r\n${root.header}`;
          return lying(root, { header });
        },
      ],
      [
        "the body is never closed",
        () =>
          mixed(
            multipart("alternative", "A", [text("a"), html("b")], { closing: "" }),
            pdf(),
            text("c"),
          ),
      ],
      [
        "the body reuses the outer boundary",
        () => mixed(multipart("alternative", "M", [text("a"), html("b")]), pdf()),
      ],
      [
        "the last boundary is missing",
        () => multipart("mixed", "M", [text("a"), pdf()], { closing: "" }),
      ],
      [
        "the last boundary is missing after a text",
        () => multipart("mixed", "M", [text("a"), pdf(), text("b")], { closing: "" }),
      ],
      [
        "text follows the last boundary",
        () => multipart("mixed", "M", [text("a"), pdf()], { closing: "\r\n--M--\r\nlist footer" }),
      ],
      [
        "the last boundary line has something after it",
        () =>
          multipart("mixed", "M", [text("a"), pdf(), text("b")], { closing: "\r\n--M--  \r\n" }),
      ],
      ["a boundary line has something after it", () => rewrite(attached(), "--M\r\n", "--M  \r\n")],
      [
        "an oddly spaced boundary line is made up for by a missing line break",
        () => {
          const closing = "\r\n--M--";
          const root = multipart("mixed", "M", [text("a"), pdf(), text("b")], { closing });
          return rewrite(root, "--M\r\n", "--M  \r\n");
        },
      ],
      [
        "an attachment declares its type twice",
        () =>
          mixed(
            text("a"),
            retyped("Content-Type: text/plain\r\nContent-Type: application/pdf\r\n\r\n"),
          ),
      ],
      [
        "a later attachment is not what the server says",
        () => mixed(text("a"), pdf(), retyped("Content-Type: text/plain\r\n\r\n")),
      ],
      ...[true, false].map((first): [string, () => Part] => [
        `a ${first ? "first" : "later"} attachment turns out to be text, and a text an attachment`,
        () => {
          const hidden = retyped(
            "Content-Type: text/plain\r\nContent-Type: application/pdf\r\n\r\n",
          );
          const header = "Content-Type: text/plain\r\nContent-Disposition: attachment\r\n\r\n";
          const shown = lying(text("b"), { header });
          return mixed(text("a"), ...(first ? [] : [pdf()]), hidden, shown);
        },
      ]),
      [
        "the attachments are inside the alternative",
        () => multipart("alternative", "A", [text("a"), html("b"), pdf()]),
      ],
      [
        "the body has an attachment of its own",
        () => mixed(multipart("mixed", "N", [text("a"), pdf(1000)]), pdf()),
      ],
      [
        "an attachment names a boundary of its own",
        () => {
          const part = retyped('Content-Type: application/pdf; boundary="Q"\r\n\r\n');
          return mixed(text("a"), {
            ...part,
            node: { ...part.node, parameters: { boundary: "Q" } },
          });
        },
      ],
      [
        "it has more parts than one command should name",
        () => mixed(text("a"), ...Array.from({ length: 51 }, () => pdf(20_000))),
      ],
    ])("%s", async (_name, build) => {
      await readBothWays(build());
      expect(wholeReads()).toBe(1);
    });

    const parts = (query: Query) => query.bodyParts !== undefined;
    const first = (query: Query) => typeof query.source === "object" && !parts(query);
    it.each<[string, Alter]>([
      [
        "gives no size",
        (reply) => {
          reply.size = undefined;
        },
      ],
      [
        "gives a size that is too small",
        (reply) => {
          reply.size = 1000;
        },
      ],
      [
        "gives a size that is slightly off",
        (reply) => {
          reply.size = (reply.size ?? 0) + 1;
        },
      ],
      [
        "sends less than was asked for",
        (reply, query) => {
          if (first(query)) reply.source = reply.source?.subarray(0, 100_000);
        },
      ],
      [
        "sends more than was asked for, but not everything",
        (reply, query) => {
          if (first(query))
            reply.source = Buffer.concat([reply.source ?? Buffer.alloc(0), Buffer.from("x")]);
        },
      ],
      [
        "leaves out a header it was asked for",
        (reply) => {
          reply.bodyParts.delete("3.mime");
        },
      ],
      [
        "leaves out a text it was asked for",
        (reply) => {
          reply.bodyParts.delete("3");
        },
      ],
      [
        "cuts a text short",
        (reply) => {
          if (reply.bodyParts.has("3")) reply.bodyParts.set("3", Buffer.from("by"));
        },
      ],
      [
        "leaves out the end of the message",
        (reply, query) => {
          if (parts(query)) reply.source = undefined;
        },
      ],
      [
        "refuses to give out parts",
        (_reply, query) => {
          if (parts(query)) throw Object.assign(new Error("no"), { responseStatus: "NO" });
        },
      ],
      [
        "does not understand the request for parts",
        (_reply, query) => {
          if (parts(query)) throw Object.assign(new Error("bad"), { responseStatus: "BAD" });
        },
      ],
    ])("the server %s", async (_name, alter) => {
      const email = await readBothWays(attached(), alter);
      expect(email.textBody).toBe("hello\nbye");
      expect(wholeReads()).toBe(1);
    });

    it("the server gives no structure", async () => {
      serve(attached(), (reply) => {
        reply.bodyStructure = undefined as any;
      });
      expect((await service.fetchEmail("INBOX", 1)).textBody).toBe("hello\nbye");
      expect(wholeReads()).toBe(1);
    });
  });

  it("reads a small message whole when the server misstates its size", async () => {
    const email = await readBothWays(text("hello"), (reply) => {
      reply.size = 5000;
    });
    expect(email.textBody).toBe("hello");
  });

  it("passes on a connection lost while reading parts", async () => {
    serve(mixed(text("hello"), pdf(), text("bye")), (_reply, query) => {
      if (query.bodyParts) throw new Error("failed");
    });
    await expect(service.fetchEmail("INBOX", 1)).rejects.toThrow("failed");
    expect(wholeReads()).toBe(0);
  });

  it("reports a message that disappears between the two reads as not found", async () => {
    serve(text("word ".repeat(150_000)));
    const answer = mockFetchOne.getMockImplementation();
    mockFetchOne.mockReset();
    mockFetchOne.mockImplementationOnce(answer as any).mockResolvedValueOnce(false);
    await expect(service.fetchEmail("INBOX", 1)).rejects.toMatchObject({ code: "EMAIL_NOT_FOUND" });
  });
});
