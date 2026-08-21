import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { hydrate, resolveCwd, scanAll } from '../harness/index.ts';
import { defaultRoots } from '../roots.ts';
import { abbreviate, isValidId } from '../text.ts';
import { EXIT } from '../exit.ts';
import { err, out } from '../io.ts';
import type { Harness, Session, SpawnSpec } from '../types.ts';

export type ResumeOptions = { prefix: string; yes: boolean; json: boolean; print: boolean };

/**
 * This is the security boundary of the tool. Everything before it is untrusted
 * parsing; this is where a parsed string turns into an exec.
 *
 * Order matters: every convo-originated failure must be raised *before* spawn,
 * because after spawn the exit code belongs to the child.
 */
export const runResume = async (
  harnesses: readonly Harness[],
  opts: ResumeOptions,
): Promise<number> => {
  // The user's own input reaches a match against ids; keep it to hex and dashes.
  if (!/^[0-9a-f-]+$/i.test(opts.prefix)) {
    err(`convo: invalid session id "${opts.prefix}"\n`);
    return EXIT.USAGE;
  }

  const { sessions } = await scanAll(harnesses);
  const flat = opts.prefix.replace(/-/g, '').toLowerCase();
  const hits = sessions.filter((s) => s.id.replace(/-/g, '').toLowerCase().startsWith(flat));

  if (hits.length === 0) {
    err(`convo: no session matching "${opts.prefix}"\n`);
    return EXIT.NO_MATCH;
  }
  if (hits.length > 1) {
    await hydrate(harnesses, hits.slice(0, 20));
    err(`convo: "${opts.prefix}" matches ${hits.length} sessions:\n`);
    const short = abbreviate(hits.map((s) => s.id));
    for (const s of hits.slice(0, 20)) {
      err(`  ${s.harness}  ${short.get(s.id)}  ${s.title ?? '(untitled)'}\n`);
    }
    return EXIT.AMBIGUOUS;
  }

  const session = hits[0] as Session;
  const harness = harnesses.find((h) => h.name === session.harness);
  if (!harness) return EXIT.INTERNAL;

  const guard = await checkTarget(session, opts.yes);
  if (guard.code !== EXIT.OK) {
    err(guard.message);
    return guard.code;
  }

  const det = harness.detect();
  if (!det.binary) {
    err(`convo: ${session.harness} is not on PATH — cannot resume\n`);
    return EXIT.HARNESS_UNAVAILABLE;
  }

  // Always spawn the resolved canonical id, never the user's raw input.
  const spec = harness.spawnSpec({ id: session.id, cwd: guard.cwd });

  if (opts.json) {
    out(
      `${JSON.stringify(
        { schemaVersion: 1, command: 'resume', data: { ...spec, shell: shellForm(spec) } },
        null,
        2,
      )}\n`,
    );
    return EXIT.OK;
  }

  // Handing an interactive TUI a non-TTY hangs the caller until timeout, which
  // is exactly what happens when an agent runs this from a shell tool.
  if (opts.print || !process.stdout.isTTY) {
    out(`${shellForm(spec)}\n`);
    return EXIT.OK;
  }

  // The resolved absolute binary path is shown so a planted PATH shim is visible.
  err(`→ ${spec.bin} ${spec.args.join(' ')}\n  in ${spec.cwd}\n`);
  return await launch(spec);
};

type Guard = { code: number; message: string; cwd: string };

const checkTarget = async (s: Session, yes: boolean): Promise<Guard> => {
  if (!s.cwd) {
    return { code: EXIT.NO_MATCH, message: `convo: session ${s.id} has no recorded working directory\n`, cwd: '' };
  }
  if (!isValidId(s.id)) {
    return { code: EXIT.USAGE, message: `convo: refusing to resume malformed id ${s.id}\n`, cwd: '' };
  }
  if (!isAbsolute(s.cwd)) {
    return { code: EXIT.USAGE, message: `convo: working directory is not absolute: ${s.cwd}\n`, cwd: '' };
  }

  let resolved: string;
  try {
    resolved = await resolveCwd(s.cwd);
  } catch {
    // ~30% of the corpus: deleted worktrees and merged branches.
    return {
      code: EXIT.NO_MATCH,
      message: `convo: working directory no longer exists\n  ${s.cwd}\n`,
      cwd: '',
    };
  }
  try {
    if (!(await stat(resolved)).isDirectory()) {
      return { code: EXIT.USAGE, message: `convo: not a directory: ${resolved}\n`, cwd: '' };
    }
  } catch {
    return { code: EXIT.NO_MATCH, message: `convo: working directory no longer exists\n  ${s.cwd}\n`, cwd: '' };
  }

  // Launching a harness in a directory is an execution primitive: all three
  // load project-scoped config from cwd, and .claude/settings.json can define
  // hooks that run shell commands. A cwd outside $HOME, or inside a harness
  // store, is not a place a real session ran from.
  if (!yes) {
    const home = homedir();
    const roots = Object.values(defaultRoots());
    const suspicious =
      !resolved.startsWith(`${home}/`) || roots.some((r) => resolved.startsWith(r));
    if (suspicious) {
      return {
        code: EXIT.USAGE,
        message:
          `convo: refusing to launch in an unexpected directory\n  ${resolved}\n` +
          `  pass --yes if this is intentional\n`,
        cwd: '',
      };
    }
  }

  return { code: EXIT.OK, message: '', cwd: resolved };
};

/** Single-quote with escape. The only place shell quoting exists in the tool. */
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * A subshell with `cd --` so a failed cd cannot fall through to running the
 * harness in whatever directory the user happens to be in.
 */
export const shellForm = (spec: SpawnSpec): string =>
  `(cd -- ${shq(spec.cwd)} && exec ${shq(spec.bin)} ${spec.args.map(shq).join(' ')})`;

const launch = (spec: SpawnSpec): Promise<number> =>
  new Promise((resolve) => {
    const child = spawn(spec.bin, spec.args, { cwd: spec.cwd, stdio: 'inherit' });
    child.on('error', (e) => {
      err(`convo: failed to launch ${spec.bin}: ${e.message}\n`);
      resolve(EXIT.HARNESS_UNAVAILABLE);
    });
    child.on('exit', (code, signal) => {
      resolve(signal ? 128 : (code ?? 0));
    });
  });
