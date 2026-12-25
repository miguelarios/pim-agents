/** Runs at most `max` tasks at a time; the rest wait their turn, first come first served. */
export class Limiter {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.running < this.max) this.running++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await task();
    } finally {
      // The slot is handed over, not freed, so a newcomer cannot take it first.
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}

/**
 * The results of work already under way, in order. Fails with what the first
 * failure *in order* threw, as soon as everything before it is done: what a
 * loop awaiting one after another would throw, and never later.
 */
export async function inOrder<T>(pending: Array<Promise<T>>): Promise<T[]> {
  // The ones after a failure are not awaited; their errors must not go unhandled.
  for (const p of pending) p.catch(() => {});
  const results: T[] = [];
  for (const p of pending) results.push(await p);
  return results;
}
