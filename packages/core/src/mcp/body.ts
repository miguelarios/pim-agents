/** Past this, a body nobody wants is cut off together with its connection. */
const MAX_DISCARDED_BYTES = 64 * 1024 * 1024;

/**
 * Reads a request body to its end, keeping it only while it fits `limit`;
 * `undefined` when it did not fit.
 *
 * An answer sent while part of the body is still unread leaves that part in
 * front of the next request on a kept-alive connection, which then hangs. A
 * reverse proxy shares those connections between callers, so a refused request
 * has to be read out too.
 */
export async function readBody(request: Request, limit: number): Promise<string | undefined> {
  if (!request.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size <= limit) chunks.push(chunk);
    else chunks.length = 0;
    if (size > MAX_DISCARDED_BYTES) break;
  }
  return size <= limit ? Buffer.concat(chunks).toString("utf8") : undefined;
}
