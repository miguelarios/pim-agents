import net from "node:net";
import { EmailError, ErrorCode } from "@miguelarios/pim-core";
import { ImapFlow } from "imapflow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImapPool } from "../services/ImapPool.js";

/** The server keeps real time while a test fakes the pool's. */
const realSetTimeout = setTimeout;

/**
 * A scripted IMAP server, so these run against the real imapflow: what
 * the pool relies on is how that behaves when a connection dies or stalls.
 */
class FakeImap {
  /** Everything after login, as `<connection><direction> <command>`. */
  log: string[] = [];
  logins = 0;
  sockets = new Set<net.Socket>();
  /** Runs before a command is answered; return false to leave it unanswered. */
  before: (command: string, socket: net.Socket) => boolean | undefined = () => undefined;
  missing = new Set<string>();
  /** Connections, by number, whose answers after login are held back this long. */
  slow = new Map<number, number>();
  /** New connections are greeted once this resolves. */
  greeting = Promise.resolve();
  refuseLogin = false;
  private server = net.createServer((socket) => this.serve(socket));

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return (this.server.address() as net.AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }

  commands(name: string): string[] {
    return this.log.filter((line) => line.includes(`> ${name}`));
  }

  private serve(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => {});
    const id = ++this.logins;
    let selected = "";
    let buffer = "";
    let queue = Promise.resolve();
    this.greeting.then(() => socket.write("* OK [CAPABILITY IMAP4rev1 UIDPLUS MOVE] ready\r\n"));

    const answer = async (line: string) => {
      const [tag, ...rest] = line.split(" ");
      const command = rest.join(" ");
      const setup = /^(CAPABILITY|LOGIN|NAMESPACE|ENABLE|ID|LIST|LSUB|LOGOUT)/.test(command);
      if (!setup) await new Promise((r) => realSetTimeout(r, this.slow.get(id) ?? 0));
      if (socket.destroyed) return;
      const reply = (...lines: string[]) => {
        if (!setup) this.log.push(`${id}< ${command.split(" ").slice(0, 2).join(" ")}`);
        socket.write(lines.map((l) => `${l}\r\n`).join(""));
      };
      const path = /^(?:SELECT|LIST "" |STATUS) ?"?([^" ]*)"?/.exec(command)?.[1] ?? "";
      if (command.startsWith("CAPABILITY"))
        reply("* CAPABILITY IMAP4rev1 UIDPLUS MOVE", `${tag} OK`);
      else if (command.startsWith("LOGIN") && this.refuseLogin)
        reply(`${tag} NO [AUTHENTICATIONFAILED] no`);
      else if (command.startsWith("LIST"))
        reply(...(this.missing.has(path) ? [] : [`* LIST () "/" ${path}`]), `${tag} OK`);
      else if (command.startsWith("SELECT")) {
        selected = this.missing.has(path) ? "" : path;
        if (selected) reply("* 1 EXISTS", "* OK [UIDVALIDITY 1] ok", `${tag} OK [READ-WRITE] ok`);
        else reply(`${tag} NO [NONEXISTENT] Mailbox doesn't exist`);
      } else if (command.startsWith("UID FETCH")) {
        if (selected) reply(`* 1 FETCH (UID 1 FLAGS (${selected}))`, `${tag} OK`);
        else reply(`${tag} BAD No mailbox selected`);
      } else if (command.startsWith("STATUS")) reply(`* STATUS ${path} (MESSAGES 1)`, `${tag} OK`);
      else if (command.startsWith("LOGOUT")) reply("* BYE", `${tag} OK`);
      else reply(`${tag} OK`);
    };

    socket.on("data", (data) => {
      buffer += data;
      const lines = buffer.split("\r\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const command = line.slice(line.indexOf(" ") + 1);
        if (!/^(CAPABILITY|LOGIN|NAMESPACE|ENABLE|ID|LIST|LSUB)/.test(command)) {
          this.log.push(`${id}> ${command}`);
        }
        if (this.before(command, socket) === false) continue;
        queue = queue.then(() => answer(line));
      }
    });
  }
}

/** Reads the message's flags, which the fake server sets to the folder name. */
const flagsIn = (folder: string) => async (client: ImapFlow) => {
  const lock = await client.getMailboxLock(folder);
  try {
    const message = await client.fetchOne("1", { flags: true }, { uid: true });
    return message ? [...(message.flags ?? [])].join() : "none";
  } finally {
    lock.release();
  }
};

describe("ImapPool", () => {
  let server: FakeImap;
  let port: number;
  let pool: ImapPool;

  const makePool = (size: number) =>
    new ImapPool(
      () =>
        new ImapFlow({
          host: "127.0.0.1",
          port,
          secure: false,
          auth: { user: "u", pass: "p" },
          logger: false,
          disableAutoIdle: true,
        }),
      size,
    );
  const readInbox = () => pool.read("INBOX", flagsIn("INBOX"));

  beforeEach(async () => {
    server = new FakeImap();
    port = await server.listen();
    pool = makePool(3);
  });

  afterEach(async () => {
    vi.useRealTimers();
    pool.close();
    await server.stop();
  });

  it("logs in once for reads that follow each other, on any folder", async () => {
    expect(await readInbox()).toBe("INBOX");
    expect(await readInbox()).toBe("INBOX");
    expect(await pool.read("Sent", flagsIn("Sent"))).toBe("Sent");
    expect(server.logins).toBe(1);
  });

  it("keeps nothing when the size is 0", async () => {
    pool = makePool(0);
    await readInbox();
    await readInbox();
    expect(server.logins).toBe(2);
    await vi.waitFor(() => expect(server.sockets.size).toBe(0));
    expect(server.commands("LOGOUT")).toHaveLength(2);
  });

  describe("freshness", () => {
    const order = () => server.log.map((l) => l.split(" ").slice(0, 2).join(" "));

    it("selects the mailbox again, and waits for that, before every read", async () => {
      await readInbox();
      server.log = [];
      await readInbox();
      expect(order()).toEqual(["1> SELECT", "1< SELECT", "1> UID", "1< UID"]);
    });

    it("selects it again when the folder is spelled another way", async () => {
      await readInbox();
      await pool.read("inbox", flagsIn("inbox"));
      expect(server.commands("SELECT")).toHaveLength(2);
    });

    it("refreshes the open mailbox before a STATUS", async () => {
      await readInbox();
      server.log = [];
      await pool.read(undefined, (client) => client.status("INBOX", { messages: true }));
      expect(order()).toEqual(["1> SELECT", "1< SELECT", "1> STATUS", "1< STATUS"]);
    });
  });

  describe("a connection that died while idle", () => {
    it("is replaced", async () => {
      await readInbox();
      for (const socket of server.sockets) socket.resetAndDestroy();
      await new Promise((r) => setTimeout(r, 20));
      expect(await readInbox()).toBe("INBOX");
      expect(server.logins).toBe(2);
    });

    it("is replaced when the reset only shows once it is used", async () => {
      await readInbox();
      server.before = (_command, socket) => {
        server.before = () => undefined;
        socket.resetAndDestroy();
        return false;
      };
      const work = vi.fn(flagsIn("INBOX"));
      expect(await pool.read("INBOX", work)).toBe("INBOX");
      expect(work).toHaveBeenCalledTimes(1);
      expect(server.logins).toBe(2);
    });

    it("costs a fraction of a second when it stays silent, and is dropped", async () => {
      await Promise.all([readInbox(), readInbox()]);
      const stuck = new Set(server.sockets);
      server.before = (_command, socket) => (stuck.has(socket) ? false : undefined);
      const work = vi.fn(flagsIn("INBOX"));
      const started = performance.now();
      expect(await pool.read("INBOX", work)).toBe("INBOX");
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(work).toHaveBeenCalledTimes(1);
      expect(server.logins).toBe(3);
      // The other one was idle over the same outage.
      await vi.waitFor(() => expect(server.sockets.size).toBe(1));
    });

    it("reports what the new connection ran into", async () => {
      await readInbox();
      server.refuseLogin = true;
      server.before = (command) => !command.startsWith("SELECT");
      await expect(readInbox()).rejects.toMatchObject({ authenticationFailed: true });
      await vi.waitFor(() => expect(server.sockets.size).toBe(0));
    });
  });

  describe("a slow server", () => {
    it("is still used when it answers before a new login would", async () => {
      await readInbox();
      server.slow.set(1, 400);
      server.greeting = new Promise(() => {});
      expect(await readInbox()).toBe("INBOX");
      // The login that was started alongside is given up, not left behind.
      await vi.waitFor(() => expect(server.sockets.size).toBe(1));
      server.slow.clear();
      await readInbox();
      expect(server.logins).toBe(2);
    });

    it("is still used when the server refuses another connection", async () => {
      await readInbox();
      server.slow.set(1, 500);
      server.refuseLogin = true;
      expect(await readInbox()).toBe("INBOX");
      await vi.waitFor(() => expect(server.sockets.size).toBe(1));
      server.slow.clear();
      expect(await readInbox()).toBe("INBOX");
      expect(server.logins).toBe(2);
    });

    it("is given up for a new connection that is ready first", async () => {
      await readInbox();
      server.slow.set(1, 5_000);
      const started = performance.now();
      expect(await readInbox()).toBe("INBOX");
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(server.logins).toBe(2);
    });
  });

  it("does not repeat a read that fails once it has started", async () => {
    await readInbox();
    server.before = (command, socket) => {
      if (!command.startsWith("UID FETCH")) return undefined;
      socket.resetAndDestroy();
      return false;
    };
    await expect(readInbox()).rejects.toThrow();
    expect(server.logins).toBe(1);
  });

  it("reports a folder that has gone the way a new connection would", async () => {
    await pool.read("Old", flagsIn("Old"));
    server.missing.add("Old");
    await expect(pool.read("Old", flagsIn("Old"))).rejects.toMatchObject({ mailboxMissing: true });
    // The refusal cost nothing: the connection is still good.
    expect(await readInbox()).toBe("INBOX");
    expect(server.logins).toBe(1);
  });

  it("keeps the connection after our own error, and drops it after an unknown one", async () => {
    const fail = (error: Error) => async () => {
      throw error;
    };
    await expect(
      pool.read(undefined, fail(new EmailError("no", ErrorCode.EMAIL_NOT_FOUND))),
    ).rejects.toThrow("no");
    await readInbox();
    expect(server.logins).toBe(1);
    await expect(pool.read("INBOX", fail(new TypeError("odd")))).rejects.toThrow("odd");
    await readInbox();
    expect(server.logins).toBe(2);
  });

  it("gives reads at the same time a connection each, and keeps only `size`", async () => {
    const all = await Promise.all(Array.from({ length: 5 }, readInbox));
    expect(all).toEqual(Array(5).fill("INBOX"));
    expect(server.logins).toBe(5);
    await vi.waitFor(() => expect(server.sockets.size).toBe(3));
    await Promise.all(Array.from({ length: 3 }, readInbox));
    expect(server.logins).toBe(5);
  });

  it("logs an unused connection out before imapflow's own timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await readInbox();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(server.sockets.size).toBe(0));
    expect(server.commands("LOGOUT")).toHaveLength(1);
  });

  it("holds nothing open once closed, not even for a read still running", async () => {
    await Promise.all([readInbox(), readInbox()]);
    const running = readInbox();
    pool.close();
    expect(await running).toBe("INBOX");
    await vi.waitFor(() => expect(server.sockets.size).toBe(0));
  });
});
