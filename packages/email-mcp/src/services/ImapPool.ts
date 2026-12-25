/**
 * A few logged-in IMAP connections, kept for the next call.
 *
 * Logging in takes about ten round trips (TCP, TLS, LOGIN, and the session
 * setup), against one to three for the work itself, so on a distant server a
 * call that connects for itself spends nearly all its time doing that.
 *
 * What a kept connection must not change:
 *
 * - **Freshness.** A mailbox that stays selected is a snapshot: Dovecot, for
 *   one, answers SORT and STATUS from the old view even straight after a NOOP.
 *   So a kept connection always starts a call by selecting its mailbox again,
 *   which is the view a new connection would get.
 * - **Failures.** A kept connection can have died unnoticed. If it dies or
 *   stays silent before answering anything, a read moves to a new connection.
 *   A write is only sent once the connection has answered, and is never sent
 *   a second time.
 * - **Isolation.** One call at a time per connection, as before.
 */
import { PimError } from "@miguelarios/pim-core";
import type { ImapFlow } from "imapflow";
import { isSelecting, pipelineAfterSelect } from "../imapPipeline.js";

/**
 * How long an unused connection is kept. Under imapflow's own 5-minute socket
 * timeout, and well under the 30 minutes RFC 3501 has servers allow.
 */
const IDLE_MS = 4 * 60_000;
/** How long a kept connection may take to answer before it is given up for dead. */
const ANSWER_MS = 3_000;
/** How long a call waits its turn on a busy connection before opening its own. */
const WAIT_MS = 1_000;

interface Connection {
  client: ImapFlow;
  state: "connecting" | "busy" | "idle" | "closed";
  /** Whether the server has completed any command since the current call began. */
  answered: boolean;
  timer?: NodeJS.Timeout;
}

type Work<T> = (client: ImapFlow) => Promise<T>;
type Settled<T> = { value: T } | { error: unknown };

const settle = <T>(promise: Promise<T>): Promise<Settled<T>> =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );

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

/**
 * Lets the process exit while a connection sits idle: a stdio server ends when
 * its client closes stdin, which an open socket would hold up. The socket is
 * not public in imapflow; without it, exit waits for the idle timeout.
 */
function holdProcessOpen(client: ImapFlow, hold: boolean): void {
  const { socket } = client as unknown as { socket?: { ref?(): void; unref?(): void } | null };
  if (hold) socket?.ref?.();
  else socket?.unref?.();
}

export class ImapPool {
  private connections = new Set<Connection>();
  private waiters: Array<(connection: Connection | undefined) => void> = [];

  /**
   * @param create makes an unconnected client
   * @param size   connections kept open; 0 makes every call connect for itself
   */
  constructor(
    private create: () => ImapFlow,
    private size: number,
  ) {}

  /**
   * Runs work that changes nothing on the server. It may run twice, so it must
   * keep its state inside the callback.
   *
   * `folder` is the first mailbox `work` locks, or undefined if it locks none.
   */
  async read<T>(folder: string | undefined, work: Work<T>): Promise<T> {
    const kept = await this.take(folder);
    if (!kept) return this.fresh(work);

    const { client } = kept;
    const selected = (client.mailbox || undefined)?.path;
    // With no folder to lock, the open mailbox is still refreshed, because
    // STATUS on it would otherwise answer from the old view.
    const path = folder ?? selected;
    if (path) {
      const refresh = settle(client.mailboxOpen(path));
      // When the mailbox is already the selected one and its SELECT is under
      // way, the work's first command queues right behind it. Otherwise wait,
      // or that command could go out first and see the old view.
      if (path === selected && isSelecting(client)) {
        const outcome = await settle(work(client));
        if ("value" in (await refresh) && !this.isStale(kept)) return this.finish(kept, outcome);
      } else {
        await refresh;
      }
      if (this.isStale(kept)) return this.replace(kept, work);
      // The server is there but refused the mailbox. The work's own lock asks
      // again and gets the error it knows how to report.
    }
    const outcome = await settle(work(client));
    if (this.isStale(kept)) return this.replace(kept, work);
    return this.finish(kept, outcome);
  }

  /**
   * Runs work that changes `folder`. The connection has to answer first, so
   * the work is started once only.
   */
  async write<T>(folder: string, work: Work<T>): Promise<T> {
    const kept = await this.take(folder);
    if (!kept) return this.fresh(work);
    await settle(kept.client.mailboxOpen(folder));
    if (this.isStale(kept)) return this.replace(kept, work);
    return this.finish(kept, await settle(work(kept.client)));
  }

  /** Runs work on a new connection, which is then kept if there is room. */
  async fresh<T>(work: Work<T>): Promise<T> {
    const connection = await this.connect();
    return this.finish(connection, await settle(work(connection.client)));
  }

  /** Drops every connection not in use. */
  closeIdle(): void {
    for (const connection of this.connections) {
      if (connection.state === "idle") connection.client.close();
    }
  }

  private async connect(): Promise<Connection> {
    const connection = this.open();
    try {
      await connection.client.connect();
    } catch (error) {
      this.retire(connection);
      throw error;
    }
    if (connection.state === "connecting") connection.state = "busy";
    return connection;
  }

  private open(): Connection {
    // Never more connections than `size`, except when that many calls run at once.
    if (this.connections.size >= this.size) {
      const spare = [...this.connections].find((c) => c.state === "idle");
      if (spare) this.retire(spare);
    }
    const connection: Connection = {
      client: this.create(),
      state: "connecting",
      answered: false,
    };
    const { client } = connection;
    pipelineAfterSelect(client);
    client.on("response", () => {
      if (connection.answered) return;
      connection.answered = true;
      clearTimeout(connection.timer);
    });
    const closed = () => this.forget(connection);
    client.on("close", closed);
    // Without a listener, an error on an idle socket would end the process.
    client.on("error", closed);
    this.connections.add(connection);
    return connection;
  }

  /** An idle connection for this call, or undefined to open a new one. */
  private async take(folder: string | undefined): Promise<Connection | undefined> {
    if (this.size === 0) return undefined;
    const all = [...this.connections];
    const idle = all.filter((c) => c.state === "idle");
    let connection: Connection | undefined =
      idle.find((c) => folder !== undefined && (c.client.mailbox || undefined)?.path === folder) ??
      idle[0];
    // While one is logged in, waiting for it is usually quicker than logging in
    // again. With room for another, that one is started too, and whichever is
    // free first is used. If all are still logging in, one more is no slower.
    if (!connection && all.some((c) => c.state === "busy")) {
      if (all.length < this.size) {
        // A failure wakes the waiting call, which then connects for itself and
        // reports what it finds.
        this.connect().then(
          (added) => this.release(added),
          () => {},
        );
      }
      connection = await this.nextReleased();
    }
    // A connection handed over can close before this call picks it up.
    if (!connection || connection.state === "closed") return undefined;

    connection.state = "busy";
    connection.answered = false;
    clearTimeout(connection.timer);
    connection.timer = setTimeout(() => connection.client.close(), ANSWER_MS);
    holdProcessOpen(connection.client, true);
    return connection;
  }

  private nextReleased(): Promise<Connection | undefined> {
    return new Promise((resolve) => {
      const waiter = (connection: Connection | undefined) => {
        clearInterval(timer);
        resolve(connection);
      };
      const timer = setInterval(() => {
        // One that is logging in will be free before a new one would.
        if ([...this.connections].some((c) => c.state === "connecting")) return;
        this.waiters = this.waiters.filter((w) => w !== waiter);
        waiter(undefined);
      }, WAIT_MS);
      this.waiters.push(waiter);
    });
  }

  /** Whether a kept connection was dead before it did anything for this call. */
  private isStale(connection: Connection): boolean {
    return !connection.answered;
  }

  private replace<T>(stale: Connection, work: Work<T>): Promise<T> {
    this.retire(stale);
    // The others were idle over the same outage.
    this.closeIdle();
    return this.fresh(work);
  }

  private finish<T>(connection: Connection, outcome: Settled<T>): T {
    if ("value" in outcome) {
      this.release(connection);
      return outcome.value;
    }
    if (leavesConnectionClean(outcome.error)) this.release(connection);
    else this.retire(connection);
    throw outcome.error;
  }

  private release(connection: Connection): void {
    if (connection.state === "closed") return;
    clearTimeout(connection.timer);
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(connection);
      return;
    }
    if (this.connections.size > this.size) {
      this.retire(connection);
      return;
    }
    connection.state = "idle";
    connection.timer = setTimeout(() => this.retire(connection), IDLE_MS);
    connection.timer.unref();
    holdProcessOpen(connection.client, false);
    // Last in, so the longest unused is the one given up or re-pointed first.
    this.connections.delete(connection);
    this.connections.add(connection);
  }

  /** Takes a connection out of the pool and logs it out in the background. */
  private retire(connection: Connection): void {
    if (connection.state === "closed") return;
    this.forget(connection);
    holdProcessOpen(connection.client, false);
    connection.client.logout().catch(() => {});
  }

  private forget(connection: Connection): void {
    connection.state = "closed";
    clearTimeout(connection.timer);
    this.connections.delete(connection);
    // Its place is free: a waiting call can open its own connection now.
    this.waiters.shift()?.(undefined);
  }
}
