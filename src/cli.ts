import { parseArgs } from 'node:util';
import { allHarnesses, HARNESS_NAMES } from './harness/index.ts';
import { runList } from './commands/list.ts';
import { runResume } from './commands/resume.ts';
import { runDoctor } from './commands/doctor.ts';
import { defaultArchiveDir, runSync } from './commands/sync.ts';
import { EXIT } from './exit.ts';
import { err, out } from './io.ts';
import type { Harness, HarnessName } from './types.ts';

const USAGE = `convo — every AI-harness conversation, from anywhere

usage:
  convo [query] [--harness N] [-n 30] [--include-empty] [--json]
  convo resume <id-prefix> [--yes] [--json]
  convo doctor [--json]
  convo sync   [--dir P] [--no-tools] [--force] [--commit] [--json]

  query substring-matches title, working directory, and branch — so
  \`convo timelock\` finds the conversation regardless of which harness ran it
  or which directory you were in.

options:
  --harness <name>   claude | codex | droid; repeatable
  -n, --limit <N>    rows to show (default 30)
  --include-empty    include sessions with no user message
  --json             machine-readable envelope on stdout
  --yes              allow resuming into an unusual working directory

sync options:
  --dir <path>       archive directory (default ~/conversations, $CONVO_ARCHIVE)
  --no-tools         export prose only, omitting tool calls and their output
  --force            re-export everything, not just what changed
  --commit           git-commit the archive afterwards

exit codes:
  0 ok · 2 usage · 3 no matches · 4 ambiguous prefix · 5 harness unavailable
`;

/** Only these are commands; anything else is the start of a list query. */
const COMMANDS = new Set(['list', 'resume', 'doctor', 'sync', 'help']);

const OPTIONS = {
  harness: { type: 'string', multiple: true },
  limit: { type: 'string', short: 'n' },
  'include-empty': { type: 'boolean' },
  json: { type: 'boolean' },
  yes: { type: 'boolean' },
  dir: { type: 'string' },
  'no-tools': { type: 'boolean' },
  force: { type: 'boolean' },
  commit: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

/**
 * parseArgs has no numeric type, and Number('abc') is NaN — which makes
 * slice(0, NaN) return an empty list. Silent wrong answers are worse than an
 * error, so validate.
 */
const parseLimit = (raw: unknown): number => {
  if (raw === undefined) return 30;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new UsageError(`--limit must be a positive integer, got "${String(raw)}"`);
  }
  return n;
};

export class UsageError extends Error {}

const parseHarnesses = (raw: unknown): HarnessName[] | undefined => {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: HarnessName[] = [];
  for (const v of raw) {
    if (!HARNESS_NAMES.includes(v as HarnessName)) {
      throw new UsageError(`unknown harness "${String(v)}" (want: ${HARNESS_NAMES.join(', ')})`);
    }
    out.push(v as HarnessName);
  }
  return out;
};

export const main = async (
  argv: string[],
  harnesses: readonly Harness[] = allHarnesses(),
): Promise<number> => {
  // `convo`, `convo -n 5`, and `convo kelpfarm` must all mean `list`. Treating
  // argv[0] as a command unconditionally would send `--harness` to the unknown-
  // command branch.
  const first = argv[0];
  const isCommand = first !== undefined && COMMANDS.has(first);
  const command = isCommand ? first : 'list';
  const rest = isCommand ? argv.slice(1) : argv;

  if (command === 'help' || (!isCommand && (first === '--help' || first === '-h'))) {
    out(USAGE);
    return EXIT.OK;
  }

  const { values, positionals } = parseArgs({
    args: rest,
    options: OPTIONS,
    allowPositionals: true,
  });

  if (values.help) {
    out(USAGE);
    return EXIT.OK;
  }

  const json = Boolean(values.json);

  switch (command) {
    case 'list':
      return await runList(harnesses, {
        query: positionals.join(' ') || undefined,
        harnesses: parseHarnesses(values.harness),
        limit: parseLimit(values.limit),
        includeEmpty: Boolean(values['include-empty']),
        json,
      });

    case 'resume': {
      const prefix = positionals[0];
      if (!prefix) throw new UsageError('resume needs a session id prefix');
      return await runResume(harnesses, {
        prefix,
        yes: Boolean(values.yes),
        json,
      });
    }

    case 'doctor':
      return await runDoctor(harnesses, json);

    case 'sync':
      return await runSync(harnesses, {
        dir: (values.dir as string | undefined) ?? defaultArchiveDir(),
        tools: !values['no-tools'],
        force: Boolean(values.force),
        commit: Boolean(values.commit),
        json,
      });

    default:
      err(`convo: unknown command "${command}"\n`);
      return EXIT.USAGE;
  }
};
