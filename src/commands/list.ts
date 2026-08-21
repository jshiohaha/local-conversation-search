import { homedir } from 'node:os';
import { hydrateAll, markCwdExists, scanAll } from '../harness/index.ts';
import { abbreviate, humanAge, pad, sanitizeCell, shortenPath, truncate } from '../text.ts';
import { EXIT } from '../exit.ts';
import { out, err } from '../io.ts';
import type { Harness, HarnessName, Session } from '../types.ts';

export type ListOptions = {
  query?: string;
  harnesses?: HarnessName[];
  limit: number;
  includeEmpty: boolean;
  json: boolean;
};

export const runList = async (
  harnesses: readonly Harness[],
  opts: ListOptions,
): Promise<number> => {
  // Always scan every harness, even when --harness filters the output. Short
  // ids must be unambiguous against the WHOLE corpus, because the prefix
  // printed here is an invitation to run `convo resume` — which scans all
  // harnesses regardless of what was filtered here.
  const { sessions, problems } = await scanAll(harnesses);
  const wanted = opts.harnesses?.length
    ? harnesses.filter((h) => opts.harnesses?.includes(h.name))
    : harnesses;

  const inScope = opts.harnesses?.length
    ? sessions.filter((s) => opts.harnesses?.includes(s.harness))
    : sessions;

  let rows: Session[];

  if (opts.query) {
    // Hydrate everything before matching. Titles and codex branches only exist
    // after hydration, so searching a "recent slab" made results depend on -n:
    // `convo axum` found nothing while `convo axum -n 2000` found three. A
    // wrong answer is worse than a slow one, and the full hydrate measures
    // ~290ms over 1,198 sessions.
    await hydrateAll(harnesses, inScope, problems);
    const q = opts.query.toLowerCase();
    rows = inScope.filter((s) =>
      [s.title, s.cwd, s.branch].some((f) => f?.toLowerCase().includes(q)),
    );
    if (!opts.includeEmpty) rows = rows.filter((s) => s.hasUserMessage);
    rows = rows.slice(0, opts.limit);
  } else {
    // No query: hydrate a small working set, then take what survives. The empty
    // filter has to run AFTER hydration, because that is where hasUserMessage
    // is resolved — filtering before it made --include-empty a silent no-op.
    rows = [];
    const step = Math.max(opts.limit * 2, 40);
    for (let from = 0; from < inScope.length && rows.length < opts.limit; from += step) {
      const batch = inScope.slice(from, from + step);
      await hydrateAll(harnesses, batch, problems);
      rows.push(...(opts.includeEmpty ? batch : batch.filter((s) => s.hasUserMessage)));
    }
    rows = rows.slice(0, opts.limit);
  }

  await markCwdExists(rows);

  if (opts.json) {
    out(
      `${JSON.stringify(
        {
          schemaVersion: 1,
          command: 'list',
          data: rows.map((s) => ({ ...s, updatedAtIso: new Date(s.updatedAt).toISOString() })),
          warnings: problems,
        },
        null,
        2,
      )}\n`,
    );
    return rows.length ? EXIT.OK : EXIT.NO_MATCH;
  }

  if (rows.length === 0) {
    // stderr, so `convo | jq` never sees prose on stdout.
    err('no conversations found\n');
    return EXIT.NO_MATCH;
  }

  const short = abbreviate(sessions.map((s) => s.id));
  const idWidth = Math.max(2, ...rows.map((s) => (short.get(s.id) ?? '').length));
  const home = homedir();
  // Titles are model-generated or, on fallback, a whole pasted prompt. Cap to
  // the terminal so one row cannot flood the listing.
  const cols = process.stdout.columns ?? 100;
  const titleWidth = Math.max(24, cols - (7 + idWidth + 5 + 34 + 12));

  out(
    `${[pad('HARNESS', 7), pad('ID', idWidth), pad('WHEN', 5), pad('PROJECT', 34), 'TITLE'].join(
      '  ',
    )}\n`,
  );

  for (const s of rows) {
    const project = s.cwd ? shortenPath(s.cwd, home) : '(unknown)';
    const mark = s.cwd && !s.cwdExists ? '⚠ ' : '';
    out(
      `${[
        pad(s.harness, 7),
        pad(short.get(s.id) ?? '', idWidth),
        pad(humanAge(s.updatedAt), 5),
        pad(sanitizeCell(project), 34),
        mark + truncate(sanitizeCell(s.title ?? '(untitled)'), titleWidth),
      ].join('  ')}\n`,
    );
  }

  if (rows.some((s) => s.cwd && !s.cwdExists)) {
    err('\n⚠ = working directory no longer exists\n');
  }
  if (problems.length) {
    err(`${problems.length} file(s) could not be read — run \`convo doctor\`\n`);
  }
  return EXIT.OK;
};
