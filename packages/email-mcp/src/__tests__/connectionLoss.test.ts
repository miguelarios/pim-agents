/**
 * What happens to a call when its mail server goes away, with the real
 * imapflow and nodemailer against small local servers: how the libraries
 * report a dropped connection is the thing under test, so neither is mocked.
 */
import net from "node:net";
import { dispatchTool } from "@miguelarios/pim-core/mcp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImapService } from "../services/ImapService.js";
import { SmtpService } from "../services/SmtpService.js";
import { EMAIL_TOOLS } from "../tools/emailTools.js";

type Reply = (socket: net.Socket, tag: string) => void;
const reset: Reply = (socket) => socket.resetAndDestroy();
const close: Reply = (socket) => socket.end();
const silent: Reply = () => {};

const TIMEOUTS = { connectionTimeout: 500, greetingTimeout: 500, socketTimeout: 500 };
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function listen(onConnection: (socket: net.Socket) => void): Promise<number> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    onConnection(socket);
  });
  cleanups.push(() => {
    server.close();
    for (const socket of sockets) socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

/** An IMAP server that accepts everything except the commands in `on`. */
function imapServer(on: Record<string, Reply>, extensions = ""): Promise<number> {
  return listen((socket) => {
    socket.write(`* OK [CAPABILITY IMAP4rev1 ${extensions}] ready\r\n`);
    let buffer = "";
    socket.on("data", (data) => {
      buffer += data.toString("latin1");
      for (let end = buffer.indexOf("\r\n"); end !== -1; end = buffer.indexOf("\r\n")) {
        const [tag, first, second] = buffer.slice(0, end).split(" ");
        buffer = buffer.slice(end + 2);
        const command = first === "UID" ? `UID ${second}` : first;
        if (!command) continue;
        if (on[command]) {
          on[command](socket, tag);
          continue;
        }
        if (command === "CAPABILITY") {
          socket.write(`* CAPABILITY IMAP4rev1 ${extensions}\r\n`);
        }
        if (command === "SELECT") {
          socket.write("* 3 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 4] ok\r\n");
        }
        if (command === "LIST") socket.write('* LIST () "/" INBOX\r\n');
        socket.write(`${tag} OK done\r\n`);
      }
    });
  });
}

/** An SMTP server that accepts everything except the steps in `on`; `.` is the message's end. */
function smtpServer(on: Record<string, Reply>): Promise<number> {
  return listen((socket) => {
    let buffer = "";
    let inMessage = false;
    const answer = (step: string, reply: string) =>
      on[step] ? on[step](socket, "") : socket.write(reply);
    answer("greeting", "220 test\r\n");
    socket.on("data", (data) => {
      buffer += data.toString("latin1");
      for (;;) {
        const end = buffer.indexOf(inMessage ? "\r\n.\r\n" : "\r\n");
        if (end === -1) return;
        const step = inMessage ? "." : buffer.slice(0, 4).trim().toUpperCase();
        buffer = buffer.slice(end + (inMessage ? 5 : 2));
        inMessage = step === "DATA";
        const replies: Record<string, string> = {
          EHLO: "250-test\r\n250 AUTH PLAIN\r\n",
          AUTH: "235 ok\r\n",
          DATA: "354 go\r\n",
        };
        answer(step, replies[step] ?? "250 ok\r\n");
      }
    });
  });
}

function config(port: number) {
  const account = { host: "127.0.0.1", port, user: "me@test.com", pass: "pw", secure: false };
  return { imap: account, smtp: account } as ConstructorParameters<typeof ImapService>[0];
}
const imapAt = (port: number) => new ImapService(config(port), { ...TIMEOUTS, uploadTimeout: 900 });
const smtpAt = (port: number) => new SmtpService(config(port), TIMEOUTS);
const MESSAGE = Buffer.from("Message-ID: <a@test.com>\r\nSubject: hi\r\n\r\nhello\r\n");
const send = (port: number) =>
  smtpAt(port).sendRawMessage(MESSAGE, { from: "me@test.com", to: ["you@test.com"] });

const FAILED = { code: "CONNECTION_FAILED", isRetryable: true };
const TIMED_OUT = { code: "CONNECTION_TIMEOUT", isRetryable: true };

describe("an IMAP connection lost mid-call", () => {
  // An `error` event nobody listens for would fail this whole file, as it
  // ended the server process.
  it.each([
    ["LOGIN", "AUTH=NONE"],
    ["SELECT", ""],
    ["UID SEARCH", ""],
    ["UID SORT", "SORT"],
  ])("fails only that call, with the reason, when reset during %s", async (command, extensions) => {
    const port = await imapServer({ [command]: reset }, extensions);
    await expect(imapAt(port).searchEmails("INBOX")).rejects.toMatchObject({
      ...FAILED,
      message: expect.stringContaining("ECONNRESET"),
    });
  });

  it("does not report a search the server hung up on as no matches", async () => {
    const port = await imapServer({ "UID SEARCH": close });
    await expect(imapAt(port).searchEmails("INBOX")).rejects.toMatchObject(FAILED);
    await expect(imapAt(port).matchEmails("INBOX", {})).rejects.toMatchObject(FAILED);
  });

  it("does not report a message it could not fetch as missing", async () => {
    const port = await imapServer({ "UID FETCH": reset });
    await expect(imapAt(port).fetchEmail("INBOX", 1)).rejects.toMatchObject(FAILED);
    await expect(imapAt(port).downloadAttachment("INBOX", 1, "2")).rejects.toMatchObject(FAILED);
  });

  it("does not report a change it could not make as refused", async () => {
    const port = await imapServer({ "UID STORE": reset }, "MOVE");
    await expect(imapAt(port).markEmails("INBOX", [1], ["\\Seen"], "add")).rejects.toMatchObject(
      FAILED,
    );
  });

  it("does not return part of a thread when a later folder cuts the connection", async () => {
    let selects = 0;
    const port = await imapServer({
      SELECT: (socket, tag) => {
        if (++selects === 2) socket.resetAndDestroy();
        else socket.write(`* 3 EXISTS\r\n${tag} OK done\r\n`);
      },
      "UID FETCH": (socket, tag) =>
        socket.write(
          `* 1 FETCH (UID 1 ENVELOPE (NIL "s" NIL NIL NIL NIL NIL NIL NIL "<r@x>"))\r\n${tag} OK done\r\n`,
        ),
    });
    await expect(imapAt(port).fetchThread("INBOX", 1, ["INBOX", "Sent"])).rejects.toMatchObject(
      FAILED,
    );
  });

  it("says a move, copy or saved message may have gone through, and not to just retry", async () => {
    const maybeSaved = {
      code: "CONNECTION_FAILED",
      isRetryable: false,
      message: expect.stringContaining("may have been done anyway"),
    };
    const port = await imapServer({ "UID COPY": reset, APPEND: reset });
    await expect(imapAt(port).copyEmails("INBOX", [1], "Old")).rejects.toMatchObject(maybeSaved);
    // The server may go on moving after the client is gone, and a second move would then copy twice.
    const moving = await imapServer({ "UID MOVE": reset }, "MOVE UIDPLUS");
    await expect(imapAt(moving).moveEmails("INBOX", [1], "Old")).rejects.toMatchObject(maybeSaved);
    await expect(imapAt(port).appendMessage("Drafts", MESSAGE, [])).rejects.toMatchObject(
      maybeSaved,
    );
  });

  it("does not offer to repeat a copy-then-delete move whose copy was made", async () => {
    const port = await imapServer({ EXPUNGE: reset });
    await expect(imapAt(port).moveEmails("INBOX", [1], "Old")).rejects.toMatchObject({
      isRetryable: false,
      message: expect.stringContaining("Copied to Old"),
    });
  });
});

describe("a connection lost while looking up a special folder", () => {
  const dispatch = async (name: string, args: Record<string, unknown>) => {
    const imap = imapAt(await imapServer({ LIST: reset }, "MOVE UIDPLUS"));
    const moveEmails = vi.spyOn(imap, "moveEmails").mockResolvedValue(undefined);
    vi.spyOn(imap, "matchEmails").mockResolvedValue({ uids: [1], sample: [] });
    vi.spyOn(imap, "fetchThread").mockResolvedValue({ rootMessageId: null, messages: [] });
    const result = await dispatchTool(EMAIL_TOOLS, name, args, { imap } as never);
    return { result, moveEmails };
  };

  it.each([
    ["get_thread", { uid: 1 }],
    ["update_draft", { uid: 1, subject: "x" }],
    ["move_email", { query: { from: "a@ex.test" }, destination: "Trash" }],
  ])("fails %s instead of going on as if there were none", async (name, args) => {
    const { result, moveEmails } = await dispatch(name, args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("CONNECTION_FAILED");
    expect(moveEmails).not.toHaveBeenCalled();
  });
});

describe("an IMAP server that says nothing", () => {
  it("times out before the greeting", async () => {
    const port = await listen(() => {});
    await expect(imapAt(port).listFolders()).rejects.toMatchObject(TIMED_OUT);
  });

  it.each(["LOGIN", "LIST", "UID SEARCH"])("times out during %s", async (command) => {
    const port = await imapServer({ [command]: silent }, "AUTH=NONE");
    const call =
      command === "LIST" ? imapAt(port).listFolders() : imapAt(port).searchEmails("INBOX");
    await expect(call).rejects.toMatchObject({
      ...TIMED_OUT,
      message: expect.stringContaining("sent nothing for 0.5 s"),
    });
  });

  it("gives a message being saved longer", async () => {
    const port = await imapServer({ APPEND: silent });
    await expect(imapAt(port).appendMessage("Drafts", MESSAGE, [])).rejects.toMatchObject({
      code: "CONNECTION_TIMEOUT",
      isRetryable: false,
      message: expect.stringContaining("sent nothing for 0.9 s"),
    });
  });

  it("waits for a slow search as long as the server reports progress", async () => {
    const port = await imapServer({
      "UID SEARCH": (socket, tag) => {
        let ticks = 0;
        const timer = setInterval(() => {
          if (++ticks < 9) return socket.write("* OK Searched 10% of the mailbox\r\n");
          clearInterval(timer);
          socket.write(`* SEARCH\r\n${tag} OK done\r\n`);
        }, 100);
      },
    });
    await expect(imapAt(port).searchEmails("INBOX")).resolves.toEqual([]);
  });
});

describe("an SMTP connection lost while sending", () => {
  it.each(["greeting", "AUTH", "MAIL", "RCPT"])(
    "is safe to retry before the message is handed over: %s",
    async (step) => {
      await expect(send(await smtpServer({ [step]: reset }))).rejects.toMatchObject(FAILED);
      await expect(send(await smtpServer({ [step]: silent }))).rejects.toMatchObject(TIMED_OUT);
    },
  );

  it.each([
    ["reset", reset, "CONNECTION_FAILED"],
    ["closed", close, "CONNECTION_FAILED"],
    ["silent", silent, "CONNECTION_TIMEOUT"],
  ])("may have been delivered once the message went out: %s", async (_name, reply, code) => {
    const maybeSent = {
      code,
      isRetryable: false,
      message: expect.stringContaining("may have been delivered"),
    };
    const port = await smtpServer({ ".": reply });
    await expect(send(port)).rejects.toMatchObject(maybeSent);
    await expect(
      smtpAt(port).sendEmail({ to: ["you@test.com"], subject: "hi", text: "hello" }),
    ).rejects.toMatchObject(maybeSent);
  });

  it("still reports the server's own refusal of the message as final or temporary", async () => {
    const refuse = (line: string) => smtpServer({ ".": (socket) => socket.write(line) });
    await expect(send(await refuse("554 no\r\n"))).rejects.toMatchObject({
      code: "SEND_FAILED",
      isRetryable: false,
    });
    await expect(send(await refuse("451 later\r\n"))).rejects.toMatchObject({
      code: "SEND_FAILED",
      isRetryable: true,
    });
  });
});
