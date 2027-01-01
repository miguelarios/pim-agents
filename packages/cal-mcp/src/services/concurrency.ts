/** The statuses of a server refusing a request because of how many it is getting. */
export const TOO_MANY = new Set([429, 503]);

/** Such a refusal where the caller would otherwise carry on without an answer. */
export class TooManyRequests extends Error {}

export const isTooMany = (error: unknown): boolean =>
  error instanceof TooManyRequests ||
  /^[\w ]+ failed: (?:\w+ returned )?(?:429|503)\b/.test(
    error instanceof Error ? error.message : String(error),
  );

/**
 * `work` for every item, at most `limit` at a time, with the results in order.
 *
 * An item starts once the one `limit` places before it is done, so never later
 * than in a loop awaiting one after another. The error thrown is also that
 * loop's: the first in order, as soon as everything before it is done. Nothing
 * further is started then.
 *
 * An error for which `tooMany` is true means the server turned the item away
 * because of the others. Once those have finished, it is done `again`, and from
 * then on one item at a time.
 */
export async function mapInOrder<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, again: boolean) => Promise<R>,
  tooMany: (error: unknown) => boolean = () => false,
): Promise<R[]> {
  const started: Array<Promise<R>> = [];
  const results: R[] = [];
  let atOnce = limit;

  const finishNext = async (): Promise<void> => {
    const i = results.length;
    try {
      results.push(await started[i]);
    } catch (error) {
      if (limit === 1 || !tooMany(error)) throw error;
      atOnce = 1;
      await Promise.allSettled(started);
      results.push(await work(items[i], true));
    }
  };

  for (const item of items) {
    while (started.length - results.length >= atOnce) await finishNext();
    const result = work(item, false);
    // One started after a failure is never awaited; its error must not go unhandled.
    result.catch(() => {});
    started.push(result);
  }
  while (results.length < started.length) await finishNext();
  return results;
}
