import { parseArgs } from 'node:util';
import { allHarnesses, HARNESS_NAMES } from './harness/index.ts';
import { runList } from './commands/list.ts';
import { runResume } from './commands/resume.ts';
import { runDoctor } from './commands/doctor.ts';
import { EXIT } from './exit.ts';
import { err, out } from './io.ts';
import type { HarnessName } from './types.ts';

const USAGE = `convo — every AI-harness conversation, from anywhere

usage:
  convo [query] [--harness N] [-n 30] [--include-empty] [--json]
  convo resume <id-prefix> [--yes] [--print] [--json]
  convo doctor [--json]

  query substring-matches title, working directory, and branch — so
  \`convo timelock\` finds the conversation regardless of which harness ran it
  or which directory you were in.

options:
  --harness <name>   claude | codex | droid; repeatable
  -n, --limit <N>    rows to show (default 30)
  --include-empty    include sessions with no user message
  --json             machine-readable envelope on stdout
  --yes              allow resuming into an unusual working directory
  --print            print the command instead of running it

exit codes:
  0 ok · 2 usage · 3 no matches · 4 ambiguous prefix · 5 harness unavailable
`;

/** Only these are commands; anything else is the start of a list query. */
const COMMANDS = new Set(['list', 'resume', 'doctor', 'help']);

const OPTIONS = {
  harness: { type: 'string', multiple: true },
  limit: { type: 'string', short: 'n' },
  'include-empty': { type: 'boolean' },
  json: { type: 'boolean' },
  yes: { type: 'boolean' },
  print: { type: 'boolean' },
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

export const main = async (argv: string[]): Promise<number> => {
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

  const harnesses = allHarnesses();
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
        print: Boolean(values.print),
        json,
      });
    }

    case 'doctor':
      return await runDoctor(harnesses, json);

    default:
      err(`convo: unknown command "${command}"\n`);
      return EXIT.USAGE;
  }
};
