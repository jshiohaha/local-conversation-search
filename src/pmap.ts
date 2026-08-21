/**
 * Bounded-concurrency map.
 *
 * Not stylistic. `Promise.all(files.map(readFile))` over a 5x corpus completes
 * but materialises the whole store at ~3.5GB RSS; this caps it. Measured
 * throughput is flat from 8 to 64 concurrent reads, so 16 is plenty — the work
 * is CPU-bound in V8, not I/O-parallelism-bound.
 */
export const pmap = async <T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
};

export const CONCURRENCY = 16;
