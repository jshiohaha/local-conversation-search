import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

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
    // A relative PATH entry (including "." ) would yield a non-absolute result,
    // which defeats the point of showing the user a resolved path.
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
};

/**
 * Must check the executable bit, not just existence: a non-executable regular
 * file named `claude` earlier on PATH would otherwise mask the real binary and
 * surface as an unexplained EACCES after the pre-spawn banner.
 */
const isExecutable = (p: string): boolean => {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
