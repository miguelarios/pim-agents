/**
 * A few logged-in IMAP connections, kept for the next read.
 *
 * Logging in takes about ten round trips (TCP, TLS, LOGIN, and the session
 * setup), against one to three for the read itself, so on a distant server a
 * call that connects for itself spends nearly all its time doing that.
 *
 * Every read on a kept connection starts by selecting the mailbox again, and
 * that one round trip does two jobs:
 *
 * - **Freshness.** A mailbox that stays selected is a snapshot. Dovecot, for
 *   one, goes on returning messages deleted since, and answers SORT and STATUS
 *   from the old view even straight after a NOOP. A new SELECT gives the view a
 *   new connection would get.
 * - **Proof of life.** A kept connection can have died unnoticed. The read is
 *   started only once the server has answered, so it runs once, on a
 *   connection known to work. If the answer is late, a new connection is
 *   started alongside and the read takes whichever is ready first, so a server
 *   that is merely slow is not mistaken for a dead one.
 *
 * Calls never share a connection, and never wait for one: with none idle, a
 * read connects for itself. Writes do not come here at all.
 */
import { PimError } from "@miguelarios/pim-core";
import type { ImapFlow } from "imapflow";

/**
 * How long an unused connection is kept. Under imapflow's own 5-minute socket
 * timeout, and well under the 30 minutes RFC 3501 has servers allow.
 */
const IDLE_MS = 4 * 60_000;
/**
 * How late an answer may be before a new connection is started alongside, as a
 * share of what logging in took on this connection. Logging in is some ten
 * round trips, so a third of it is several times what one answer needs, near or
 * far, and it bounds what a dead connection can add to a call.
 */
const LATE_SHARE = 1 / 3;
/** On a local network a login is so quick that any hiccup would look late. */
const LATE_MIN_MS = 250;
/** How much longer a late connection gets once the one started alongside has failed. */
const LAST_CHANCE_MS = 3_000;

interface Connection {
  client: ImapFlow;
  loginMs: number;
  idleTimer?: NodeJS.Timeout;
}

/**
 * Whether an error leaves the connection between commands: one this server
 * raised itself, or a refusal, which is a completed command. After anything
 * else the connection may be mid-reply, so it is not kept.
 */
function leavesConnectionClean(error: unknown): boolean {
  return (
    error instanceof PimError ||
    typeof (error as { responseStatus?: unknown } | undefined)?.responseStatus === "string"
  );
}

/** `answer`, or false if it takes longer than `ms`. */
async function within(answer: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const tooLate = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([answer, tooLate]);
  } finally {
    clearTimeout(timer);
  }
}

async function logOut({ client }: Connection): Promise<void> {
  await client.logout().catch(() => {});
}

export class ImapPool {
  /** Connections not in use, the longest unused first. */
  private idle: Connection[] = [];

  /**
   * @param create makes an unconnected client
   * @param size   unused connections kept open; 0 makes every read connect for itself
   */
  constructor(
    private create: () => ImapFlow,
    private size: number,
  ) {}

  /**
   * Runs work that changes nothing on the server.
   *
   * `folder` is the first mailbox `work` locks, or undefined if it locks none.
   */
  async read<T>(folder: string | undefined, work: (client: ImapFlow) => Promise<T>): Promise<T> {
    const connection = await this.ready(folder);
    let keep = false;
    try {
      const result = await work(connection.client);
      keep = true;
      return result;
    } catch (error) {
      keep = leavesConnectionClean(error);
      throw error;
    } finally {
      // A logout is waited for, as it is after a write: a call that answered
      // sooner would let the next ones log in while this connection still
      // counts towards the server's limit.
      if (keep) await this.release(connection);
      else await logOut(connection);
    }
  }

  /** Drops the unused connections. */
  closeIdle(): void {
    for (const connection of this.idle.splice(0)) {
      clearTimeout(connection.idleTimer);
      connection.client.close();
    }
  }

  /** Drops the unused connections, and keeps none from here on. */
  close(): void {
    this.size = 0;
    this.closeIdle();
  }

  /** A connection the server is known to be answering on. */
  private async ready(folder: string | undefined): Promise<Connection> {
    // The last one used is the least likely to have died.
    const kept = this.idle.pop();
    if (!kept) return this.connect().login;
    clearTimeout(kept.idleTimer);

    const alive = this.refresh(kept.client, folder);
    if (await within(alive, Math.max(LATE_MIN_MS, kept.loginMs * LATE_SHARE))) return kept;

    const spare = this.connect();
    let chosen: Connection | undefined;
    try {
      chosen = await Promise.race([
        alive.then((ok) => (ok ? kept : spare.login)),
        // A server that allows no further connection may still answer on the kept
        // one, which is all a read that connects for itself would have needed.
        spare.login.catch(async (error) => {
          if (await within(alive, LAST_CHANCE_MS)) return kept;
          throw error;
        }),
      ]);
      return chosen;
    } finally {
      if (chosen === kept) {
        spare.client.close();
      } else {
        kept.client.close();
        // The others were unused over the same outage.
        this.closeIdle();
      }
    }
  }

  /**
   * Selects the mailbox again; resolves to whether the server answered. A
   * refusal is an answer: the work's own lock then asks again, and gets the
   * error it knows how to report.
   */
  private async refresh(client: ImapFlow, folder: string | undefined): Promise<boolean> {
    // With no folder to lock, the open one is still refreshed, because STATUS
    // on it would otherwise answer from the old view.
    const path = folder ?? (client.mailbox || undefined)?.path;
    try {
      if (path) await client.mailboxOpen(path);
      else await client.noop();
    } catch {
      // `usable` says whether that was a refusal or the end of the connection.
    }
    return client.usable;
  }

  private connect(): { client: ImapFlow; login: Promise<Connection> } {
    const client = this.create();
    // Without a listener, an error on an unused socket would end the process.
    // imapflow closes the connection after it, which is handled below.
    client.on("error", () => {});
    const started = performance.now();
    const login = client.connect().then(() => {
      const connection: Connection = { client, loginMs: performance.now() - started };
      client.on("close", () => {
        clearTimeout(connection.idleTimer);
        this.idle = this.idle.filter((c) => c !== connection);
      });
      return connection;
    });
    // One started as a spare may fail after the call has moved on.
    login.catch(() => client.close());
    return { client, login };
  }

  private async release(connection: Connection): Promise<void> {
    if (!connection.client.usable) return;
    if (this.idle.length >= this.size) return logOut(connection);
    connection.idleTimer = setTimeout(() => {
      this.idle = this.idle.filter((c) => c !== connection);
      void logOut(connection);
    }, IDLE_MS);
    connection.idleTimer.unref();
    this.idle.push(connection);
  }
}
