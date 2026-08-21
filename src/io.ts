/**
 * stdout carries requested data and nothing else; stderr carries everything
 * else. That is what makes `convo --json | jq` and `convo | head -5` safe.
 */

/** `convo | head -5` closes the pipe early; that is success, not a crash. */
export const installEpipeGuard = (): void => {
  const swallow = (e: NodeJS.ErrnoException): void => {
    if (e.code === 'EPIPE') process.exit(0);
    throw e;
  };
  process.stdout.on('error', swallow);
  process.stderr.on('error', swallow);
};

export const out = (s: string): void => {
  try {
    process.stdout.write(s);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPIPE') throw e;
  }
};

export const err = (s: string): void => {
  try {
    process.stderr.write(s);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPIPE') throw e;
  }
};
