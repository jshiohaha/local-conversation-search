import { statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { HarnessName, Problem } from '../types.ts';

export const existsDir = async (p: string): Promise<boolean> => {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
};

export const existsDirSync = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Depth-1 walk: <root>/<munged-cwd>/<uuid>.jsonl. Shared by claude and droid,
 * which lay their stores out identically.
 *
 * Never recurses. Claude keeps subagent transcripts at
 * <munged>/<uuid>/subagents/agent-*.jsonl — those are not resumable sessions,
 * and not recursing excludes them structurally rather than by filename filter.
 */
export const listJsonlDepth1 = async (
  root: string,
  harness: HarnessName,
  problems: Problem[],
): Promise<string[]> => {
  const out: string[] = [];
  const dirs = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = join(root, d.name);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.name.endsWith('.jsonl')) continue;
      if (e.isSymbolicLink()) {
        problems.push({ harness, file: join(dir, e.name), kind: 'symlink', detail: 'skipped' });
        continue;
      }
      if (e.isFile()) out.push(join(dir, e.name));
    }
  }
  return out;
};
