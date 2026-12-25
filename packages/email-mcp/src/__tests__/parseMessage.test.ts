import type * as Mailparser from "mailparser";
import { simpleParser } from "mailparser";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ImapService } from "../services/ImapService.js";

const mockFetchOne = vi.hoisted(() => vi.fn());

vi.mock("imapflow", () => ({
  ImapFlow: vi.fn().mockImplementation(() => ({
    connect: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
    fetchOne: mockFetchOne,
  })),
}));

// The real parser, wrapped so that a test can see how it was called.
vi.mock("mailparser", async (importOriginal) => {
  const actual = await importOriginal<typeof Mailparser>();
  return { ...actual, simpleParser: vi.fn(actual.simpleParser) };
});

const TEXT = "Footer: write to list@example.com & unsubscribe <here>";
const text = { type: "text/plain", body: TEXT };
const html = { type: "text/html", body: "<p>Hello</p>" };
const emptyHtml = { type: "text/html", body: "" };

interface Part {
  type: string;
  body?: string;
  childNodes?: Part[];
}

function multipart(subtype: string, ...childNodes: Part[]): Part {
  return { type: `multipart/${subtype}`, childNodes };
}

function render(part: Part, depth = 0): string {
  if (!part.childNodes) return `Content-Type: ${part.type}; charset=utf-8\r\n\r\n${part.body}`;
  const boundary = `b${depth}`;
  const children = part.childNodes.map((c) => `--${boundary}\r\n${render(c, depth + 1)}\r\n`);
  return `Content-Type: ${part.type}; boundary="${boundary}"\r\n\r\n${children.join("")}--${boundary}--\r\n`;
}

async function read(part: Part, bodyStructure: Part = part) {
  const source = Buffer.from(
    `From: a@example.com\r\nSubject: Hi\r\nMIME-Version: 1.0\r\n${render(part)}`,
  );
  mockFetchOne.mockResolvedValueOnce({ source, bodyStructure });
  const service = new ImapService({
    imap: { host: "imap.test.com", port: 993, secure: true, user: "u", pass: "p" },
    smtp: { host: "smtp.test.com", port: 587, secure: false, user: "u", pass: "p" },
  });
  const email = await service.fetchEmail("INBOX", 1);
  const calls = vi.mocked(simpleParser).mock.calls.length;
  const full = await simpleParser(source);
  return { email, full, calls };
}

describe("fetchEmail body parsing (#231)", () => {
  beforeEach(() => {
    vi.mocked(simpleParser).mockClear();
  });

  it.each<[string, Part]>([
    ["plain text", text],
    ["HTML", html],
    ["plain text with an HTML alternative", multipart("alternative", text, html)],
  ])("never builds the unused HTML copy of the text: %s", async (_, part) => {
    const { email, full, calls } = await read(part);

    expect(calls).toBe(1);
    expect(vi.mocked(simpleParser).mock.calls[0][1]).toMatchObject({ skipTextToHtml: true });
    expect(email.textBody).toBe(full.text);
    expect(email.htmlBody).toBe(full.html || undefined);
  });

  it.each<[string, Part]>([
    ["after it", multipart("mixed", html, text)],
    ["before it", multipart("mixed", text, html)],
    ["between two", multipart("mixed", html, text, html)],
    ["after an alternative", multipart("mixed", multipart("alternative", text, html), text)],
    ["beside an empty HTML part", multipart("mixed", emptyHtml, text)],
  ])("keeps plain text shown beside an HTML part: %s", async (_, part) => {
    const { email, full, calls } = await read(part);

    expect(calls).toBe(1);
    expect(email.htmlBody).toContain("&amp; unsubscribe");
    expect(email.htmlBody).toBe(full.html);
    expect(email.textBody).toBe(full.text);
  });

  it.each([
    ["HTML", html],
    ["empty HTML", emptyHtml],
  ])("keeps plain text beside %s that the server describes as something else", async (_, part) => {
    const { email, full } = await read(multipart("mixed", part, text), text);

    expect(email.htmlBody).toContain("&amp; unsubscribe");
    expect(email.htmlBody).toBe(full.html);
  });
});
