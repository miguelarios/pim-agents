/**
 * Sends the command after a SELECT without waiting for the SELECT's reply.
 *
 * A pooled connection starts every call by selecting its mailbox again, and
 * imapflow sends one command at a time, so that costs a full round trip before
 * the real command leaves. IMAP lets a client send both at once (RFC 3501
 * §5.5), and a SELECT is the one command where that is unambiguous: the server
 * must finish it before it can run anything that depends on the mailbox, so the
 * replies cannot mix. Only that pair is sent together. Longer pipelines are
 * not: Dovecot answers some of those out of order.
 *
 * imapflow has no option for this, so it wraps two of its internal methods. If
 * they are not there, nothing is wrapped and the command waits, as it always did.
 */
import type { ImapFlow } from "imapflow";

interface Request {
  tag: string;
  command: string;
}

interface Internals {
  send?: (request: Request) => Promise<void>;
  trySend?: () => Promise<void>;
  requestQueue?: Request[];
  currentRequest?: Request | false;
  commandParts?: unknown[];
}

/** Commands that only read, so sending one early can never change anything. */
const READS = new Set(["FETCH", "UID FETCH", "SEARCH", "UID SEARCH", "UID SORT", "STATUS", "LIST"]);

/**
 * True while a SELECT is the command in progress, so that whatever is issued
 * next is sent after it. False too when imapflow no longer says.
 */
export function isSelecting(client: ImapFlow): boolean {
  const { currentRequest } = client as unknown as Internals;
  return currentRequest ? currentRequest.command === "SELECT" : false;
}

export function pipelineAfterSelect(client: ImapFlow): void {
  const internals = client as unknown as Internals;
  if (
    typeof internals.send !== "function" ||
    typeof internals.trySend !== "function" ||
    !Array.isArray(internals.requestQueue)
  ) {
    return;
  }
  const send = internals.send.bind(client);
  const trySend = internals.trySend.bind(client);
  let written: Promise<void> = Promise.resolve();
  let early: string | undefined;

  internals.send = (request) => {
    // Its turn has come, but it is already on its way.
    if (request.tag === early) {
      early = undefined;
      return Promise.resolve();
    }
    written = send(request);
    return written;
  };

  internals.trySend = async () => {
    await trySend();
    const select = internals.currentRequest;
    if (!select || select.command !== "SELECT" || early !== undefined) return;
    // send() compiles before it writes, so the SELECT may not be out yet.
    await written;
    const next = internals.requestQueue?.[0];
    if (
      internals.currentRequest !== select ||
      early !== undefined ||
      !next ||
      !READS.has(next.command) ||
      // The SELECT is waiting to send a literal; nothing may cut in.
      internals.commandParts?.length
    ) {
      return;
    }
    early = next.tag;
    await send(next);
  };
}
