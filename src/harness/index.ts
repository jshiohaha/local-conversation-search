import { realpath, stat } from 'node:fs/promises';
import { binaryOverride, codexArchiveRoot, codexIndexFile, defaultRoots } from '../roots.ts';
import type { Roots } from '../roots.ts';
import { claudeHarness } from './claude.ts';
import { codexHarness } from './codex.ts';
import { droidHarness } from './droid.ts';
import type { Harness, HarnessName, Problem, ScanResult, Session } from '../types.ts';

export const HARNESS_NAMES: readonly HarnessName[] = ['claude', 'codex', 'droid'];

/** The only place that enumerates harnesses. */
export const allHarnesses = (
  roots: Roots = defaultRoots(),
  env: NodeJS.ProcessEnv = process.env,
): Harness[] => [
  claudeHarness(roots.claude, binaryOverride('claude', env)),
  codexHarness(roots.codex, {
    archiveRoot: codexArchiveRoot(env),
    indexFile: codexIndexFile(env),
    binOverride: binaryOverride('codex', env),
  }),
  droidHarness(roots.droid, binaryOverride('droid', env)),
];

/**
 * Scan every requested harness and merge.
 *
 * Failure isolation is structural, at three levels: a bad line is skipped by
 * tryParse, a bad file becomes a Problem, and a harness that throws outright is
 * recorded and skipped while the others still list. That last level is why this
 * uses allSettled rather than Promise.all — if the codex root vanishes
 * mid-scan, claude and droid must still produce a listing.
 */
export const scanAll = async (harnesses: readonly Harness[]): Promise<ScanResult> => {
  const settled = await Promise.allSettled(harnesses.map((h) => h.scan()));
  const sessions: Session[] = [];
  const problems: Problem[] = [];

  settled.forEach((res, i) => {
    const h = harnesses[i] as Harness;
    if (res.status === 'fulfilled') {
      sessions.push(...res.value.sessions);
      problems.push(...res.value.problems);
    } else {
      problems.push({
        harness: h.name,
        file: h.detect().storeRoot,
        kind: 'unparseable',
        detail: `harness scan failed: ${String(res.reason)}`,
      });
    }
  });

  // mtime ties are routine — 50 codex sessions can share a second — so the
  // secondary key is what makes output deterministic and testable.
  sessions.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  // Problems are pushed from concurrent workers, so their order is I/O-timing
  // dependent. Sort so `doctor --json` is reproducible.
  problems.sort((a, b) => a.harness.localeCompare(b.harness) || a.file.localeCompare(b.file));
  return { sessions, problems };
};

/**
 * Hydrate the given rows. Grouped so each harness batches its own.
 *
 * Failures land in `problems` rather than vanishing: a hydrate that throws used
 * to blank every title from that harness with nothing reported anywhere.
 */
export const hydrateAll = async (
  harnesses: readonly Harness[],
  sessions: Session[],
  problems: Problem[],
): Promise<void> => {
  await Promise.allSettled(
    harnesses.map((h) => {
      const mine = sessions.filter((s) => s.harness === h.name);
      return mine.length ? h.hydrate(mine, problems) : Promise.resolve();
    }),
  );
};

/**
 * ~30% of sessions point at directories that no longer exist — deleted
 * worktrees and merged branches. Marked rather than hidden: the title is still
 * the answer to "where did I fix this?"
 */
export const markCwdExists = async (sessions: Session[]): Promise<void> => {
  await Promise.all(
    sessions.map(async (s) => {
      if (!s.cwd) return;
      try {
        s.cwdExists = (await stat(s.cwd)).isDirectory();
      } catch {
        s.cwdExists = false;
      }
    }),
  );
};

/**
 * Resolve symlinks before both the safety check and the spawn, so they cannot
 * be aimed at different places between the two.
 */
export const resolveCwd = async (cwd: string): Promise<string> => realpath(cwd);
