import { existsSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * Resolve a harness binary to an absolute path.
 *
 * Shown to the user before spawning, because `claude` and `droid` live in
 * user-writable ~/.local/bin: printing the resolved path makes a planted shim
 * visible rather than silent.
 */
export const resolveBinary = (
  name: string,
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null => {
  if (override) return isExecutable(override) ? override : null;
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
};

const isExecutable = (p: string): boolean => {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
};
