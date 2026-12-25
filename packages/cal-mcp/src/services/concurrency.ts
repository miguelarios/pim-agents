/**
 * `work` for every item, at most `limit` at a time, with the results in order.
 *
 * An item starts once the one `limit` places before it is done, so never later
 * than in a loop awaiting one after another. The error thrown is also that
 * loop's: the first in order, as soon as everything before it is done. Nothing
 * further is started then.
 */
export async function mapInOrder<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const started: Array<Promise<R>> = [];
  const results: R[] = [];
  for (const item of items) {
    if (started.length >= limit) results.push(await started[results.length]);
    const result = work(item);
    // One started after a failure is never awaited; its error must not go unhandled.
    result.catch(() => {});
    started.push(result);
  }
  while (results.length < started.length) results.push(await started[results.length]);
  return results;
}
