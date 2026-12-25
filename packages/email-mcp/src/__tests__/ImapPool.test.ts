import net from "node:net";
import { EmailError, ErrorCode } from "@miguelarios/pim-core";
import { ImapFlow } from "imapflow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImapPool } from "../services/ImapPool.js";

/** The server keeps real time while a test fakes the pool's. */
const realSetTimeout = setTimeout;

/**
 * A scripted IMAP server, so these run against the real imapflow: the pool
 * leans on its command queue, which a mock would only restate.
 */
class FakeImap {
  /** Everything after login, as `<connection><direction> <command>`. */
  log: string[] = [];
  logins = 0;
  sockets = new Set<net.Socket>();
  /** Runs before a command is answered; return false to leave it unanswered. */
  before: (command: string, socket: net.Socket) => boolean | undefined = () => undefined;
  missing = new Set<string>();
  replyDelay = 0;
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
      if (!setup) await new Promise((r) => realSetTimeout(r, this.replyDelay));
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

const flag = (folder: string) => async (client: ImapFlow) => {
  const lock = await client.getMailboxLock(folder);
  try {
    return await client.messageFlagsAdd("1", ["\\Seen"], { uid: true });
  } finally {
    lock.release();
  }
};

describe("ImapPool", () => {
  let server: FakeImap;
  let port: number;
  let pool: ImapPool;

  const makePool = (size: number, tamper: (client: ImapFlow) => void = () => {}) =>
    new ImapPool(() => {
      const client = new ImapFlow({
        host: "127.0.0.1",
        port,
        secure: false,
        auth: { user: "u", pass: "p" },
        logger: false,
        disableAutoIdle: true,
      });
      tamper(client);
      return client;
    }, size);

  beforeEach(async () => {
    server = new FakeImap();
    port = await server.listen();
    pool = makePool(3);
  });

  afterEach(async () => {
    vi.useRealTimers();
    pool.closeIdle();
    await server.stop();
  });

  it("logs in once for calls that follow each other, and on any folder", async () => {
    expect(await pool.read("INBOX", flagsIn("INBOX"))).toBe("INBOX");
    expect(await pool.read("INBOX", flagsIn("INBOX"))).toBe("INBOX");
    expect(await pool.read("Sent", flagsIn("Sent"))).toBe("Sent");
    expect(await pool.write("INBOX", flag("INBOX"))).toBe(true);
    expect(server.logins).toBe(1);
  });

  describe("freshness", () => {
    it("selects the mailbox again before every call on a kept connection", async () => {
      await pool.read("INBOX", flagsIn("INBOX"));
      server.log = [];
      await pool.read("INBOX", flagsIn("INBOX"));
      await pool.write("INBOX", flag("INBOX"));
      expect(server.log.filter((l) => l.includes(">")).map((l) => l.split(" ")[1])).toEqual([
        "SELECT",
        "UID",
        "SELECT",
        "UID",
      ]);
    });

    it("selects it again when the folder is spelled another way", async () => {
      await pool.read("INBOX", flagsIn("INBOX"));
      await pool.read("inbox", flagsIn("inbox"));
      expect(server.commands("SELECT")).toHaveLength(2);
    });

    it("refreshes the open mailbox before a STATUS", async () => {
      await pool.read("INBOX", flagsIn("INBOX"));
      server.log = [];
      await pool.read(undefined, (client) => client.status("INBOX", { messages: true }));
      expect(server.log[0]).toMatch(/> SELECT INBOX/);
    });

    it("never lets the call overtake the SELECT when that has to LIST first", async () => {
      await pool.read("INBOX", flagsIn("INBOX"));
      server.log = [];
      // list() replaces what imapflow knows of each folder; an unlisted one is
      // looked up again before it is selected.
      await pool.read("INBOX", async (client) => {
        (client as unknown as { folders: Map<string, unknown> }).folders.clear();
      });
      server.log = [];
      await pool.read("INBOX", flagsIn("INBOX"));
      expect(server.log.map((l) => l.split(" ").slice(0, 2).join(" "))).toEqual([
        "1> SELECT",
        "1< SELECT",
        "1> UID",
        "1< UID",
      ]);
    });
  });

  describe("sending the first command with the SELECT", () => {
    const order = () => server.log.map((l) => l.split(" ").slice(0, 2).join(" "));

    it("does so for a read", async () => {
      await pool.read("INBOX", flagsIn("INBOX"));
      server.log = [];
      server.replyDelay = 50;
      expect(await pool.read("INBOX", flagsIn("INBOX"))).toBe("INBOX");
      expect(order()).toEqual(["1> SELECT", "1> UID", "1< SELECT", "1< UID"]);
    });

    it("never does so for a write", async () => {
      await pool.read("INBOX", flagsIn("INBOX"));
      server.log = [];
      server.replyDelay = 50;
      await pool.write("INBOX", flag("INBOX"));
      expect(order()).toEqual(["1> SELECT", "1< SELECT", "1> UID", "1< UID"]);
    });

    it("waits its turn, with the same result, when imapflow's internals have moved", async () => {
      pool = makePool(3, (client) => {
        // The wrapper finds no queue to look at while it is being installed.
        const internals = client as unknown as { requestQueue: unknown };
        const queue = internals.requestQueue;
        internals.requestQueue = undefined;
        queueMicrotask(() => {
          internals.requestQueue = queue;
        });
      });
      await pool.read("INBOX", flagsIn("INBOX"));
      server.log = [];
      server.replyDelay = 50;
      expect(await pool.read("INBOX", flagsIn("INBOX"))).toBe("INBOX");
      expect(order()).toEqual(["1> SELECT", "1< SELECT", "1> UID", "1< UID"]);
    });
  });

  describe("a connection that died while idle", () => {
    it("is replaced, for a read and for a write", async () => {
      for (const call of [
        () => pool.read("INBOX", flagsIn("INBOX")),
        () => pool.write("INBOX", flag("INBOX")),
      ]) {
        await call();
        const before = server.logins;
        for (const socket of server.sockets) socket.resetAndDestroy();
        await new Promise((r) => setTimeout(r, 20));
        await expect(call()).resolves.toBeTruthy();
        expect(server.logins).toBe(before + 1);
      }
    });

    it("is replaced when the reset only shows once the command is sent", async () => {
      await pool.read("INBOX", flagsIn("INBOX"));
      let once = true;
      server.before = (command, socket) => {
        if (!once || !command.startsWith("SELECT")) return undefined;
        once = false;
        socket.resetAndDestroy();
        return false;
      };
      expect(await pool.read("INBOX", flagsIn("INBOX"))).toBe("INBOX");
      expect(server.logins).toBe(2);
    });

    it.each(["read", "write"] as const)("is given up when it stays silent (%s)", async (kind) => {
      await pool.read("INBOX", flagsIn("INBOX"));
      const [stuck] = server.sockets;
      server.before = (_command, socket) => (socket === stuck ? false : undefined);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const work = vi.fn(kind === "read" ? flagsIn("INBOX") : flag("INBOX"));
      const result = pool[kind]("INBOX", work as (client: ImapFlow) => Promise<unknown>);
      await vi.advanceTimersByTimeAsync(3_000);
      vi.useRealTimers();
      await expect(result).resolves.toBeTruthy();
      // A write is not started on a connection that has not answered.
      if (kind === "write") expect(work).toHaveBeenCalledTimes(1);
      expect(server.commands("UID STORE")).toHaveLength(kind === "write" ? 1 : 0);
    });
  });

  it("never sends a write twice, even when its reply is lost", async () => {
    await pool.read("INBOX", flagsIn("INBOX"));
    server.before = (command, socket) => {
      if (!command.startsWith("UID STORE")) return undefined;
      socket.resetAndDestroy();
      return false;
    };
    const work = vi.fn(async (client: ImapFlow) => {
      if (!(await flag("INBOX")(client))) throw new Error("not stored");
    });
    await expect(pool.write("INBOX", work)).rejects.toThrow();
    expect(work).toHaveBeenCalledTimes(1);
    expect(server.commands("UID STORE")).toHaveLength(1);
  });

  it("does not repeat a read that fails after the connection answered", async () => {
    await pool.read("INBOX", flagsIn("INBOX"));
    server.before = (command, socket) => {
      if (!command.startsWith("UID FETCH")) return undefined;
      setTimeout(() => socket.resetAndDestroy(), 20);
      return false;
    };
    await expect(pool.read("INBOX", flagsIn("INBOX"))).rejects.toThrow();
    expect(server.logins).toBe(1);
  });

  it("reports a folder that has gone the way a new connection would", async () => {
    await pool.read("Old", flagsIn("Old"));
    server.missing.add("Old");
    await expect(pool.read("Old", flagsIn("Old"))).rejects.toMatchObject({ mailboxMissing: true });
    // The refusal cost nothing: the connection is still good.
    expect(await pool.read("INBOX", flagsIn("INBOX"))).toBe("INBOX");
    expect(server.logins).toBe(1);
  });

  it("keeps the connection after our own error, and drops it after an unknown one", async () => {
    const fail = (error: Error) => async () => {
      throw error;
    };
    await expect(
      pool.read(undefined, fail(new EmailError("no", ErrorCode.EMAIL_NOT_FOUND))),
    ).rejects.toThrow("no");
    await pool.read("INBOX", flagsIn("INBOX"));
    expect(server.logins).toBe(1);
    await expect(pool.read("INBOX", fail(new TypeError("odd")))).rejects.toThrow("odd");
    await pool.read("INBOX", flagsIn("INBOX"));
    expect(server.logins).toBe(2);
  });

  describe("calls at the same time", () => {
    const both = (n: number, work = flagsIn("INBOX")) =>
      Promise.all(Array.from({ length: n }, () => pool.read("INBOX", work)));

    it("each get their own connection when none is warm, and only `size` are kept", async () => {
      await both(5);
      expect(server.logins).toBe(5);
      await vi.waitFor(() => expect(server.sockets.size).toBe(3));
    });

    it("take turns on the warm ones", async () => {
      await both(3);
      expect(await both(12)).toEqual(Array(12).fill("INBOX"));
      expect(server.logins).toBe(3);
    });

    it("share the one warm connection while more log in", async () => {
      await both(1);
      let greet = () => {};
      server.greeting = new Promise<void>((resolve) => {
        greet = resolve;
      });
      // Nothing else can log in yet, so these can only have used the first.
      expect(await both(5)).toEqual(Array(5).fill("INBOX"));
      greet();
      await vi.waitFor(() => expect(server.logins).toBe(3));
      expect(await both(6)).toEqual(Array(6).fill("INBOX"));
      expect(server.logins).toBe(3);
    });

    it("see the real error when neither the warm connection nor a new one works", async () => {
      await both(1);
      server.refuseLogin = true;
      server.before = (command, socket) => {
        if (!command.startsWith("SELECT")) return undefined;
        socket.resetAndDestroy();
        return false;
      };
      const results = await Promise.allSettled(
        [1, 2, 3].map(() => pool.read("INBOX", flagsIn("INBOX"))),
      );
      for (const result of results) {
        expect(result).toMatchObject({ reason: { authenticationFailed: true } });
      }
    });

    it("do not wait for long behind a slow one", async () => {
      pool = makePool(1);
      await both(1);
      let finish = () => {};
      const slow = pool.read("INBOX", async (client) => {
        const flags = await flagsIn("INBOX")(client);
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return flags;
      });
      expect((await both(1))[0]).toBe("INBOX");
      expect(server.logins).toBe(2);
      finish();
      await slow;
      await vi.waitFor(() => expect(server.sockets.size).toBe(1));
    });
  });

  it("logs an unused connection out before imapflow's own timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await pool.read("INBOX", flagsIn("INBOX"));
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(server.sockets.size).toBe(0));
    expect(server.commands("LOGOUT")).toHaveLength(1);
  });

  it("closes what is idle on request", async () => {
    await pool.read("INBOX", flagsIn("INBOX"));
    pool.closeIdle();
    await vi.waitFor(() => expect(server.sockets.size).toBe(0));
  });
});
