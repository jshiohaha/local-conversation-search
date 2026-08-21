import type { HarnessName, Problem, Session } from '../types.ts';

/**
 * Per-file failure isolation.
 *
 * Without this, any rejection inside a pmap body propagates out of scan() and
 * is caught by the allSettled in harness/index.ts — which converts ONE bad file
 * into "this entire harness produced nothing". EACCES is the easy demo, but
 * ENOENT is what actually happens: these stores are live-appended and rotated
 * by the harnesses themselves, so a file vanishing between readdir and stat is
 * a matter of when, not if.
 *
 * The guard belongs here rather than inside pmap: pmap swallowing errors would
 * hide real bugs everywhere else.
 */
export const perFile = async (
  harness: HarnessName,
  file: string,
  problems: Problem[],
  fn: () => Promise<Session | null>,
): Promise<Session | null> => {
  try {
    return await fn();
  } catch (e) {
    problems.push({
      harness,
      file,
      kind: 'unreadable',
      detail: (e as NodeJS.ErrnoException).code ?? String(e),
    });
    return null;
  }
};

/** Same, for hydration, where a failure means a missing title rather than a missing row. */
export const perFileVoid = async (
  harness: HarnessName,
  file: string,
  problems: Problem[],
  fn: () => Promise<void>,
): Promise<void> => {
  try {
    await fn();
  } catch (e) {
    problems.push({
      harness,
      file,
      kind: 'unreadable',
      detail: `hydrate: ${(e as NodeJS.ErrnoException).code ?? String(e)}`,
    });
  }
};
