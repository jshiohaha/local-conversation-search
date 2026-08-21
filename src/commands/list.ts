import { homedir } from 'node:os';
import { hydrate, markCwdExists, scanAll } from '../harness/index.ts';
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
  const wanted = opts.harnesses?.length
    ? harnesses.filter((h) => opts.harnesses?.includes(h.name))
    : harnesses;

  const { sessions, problems } = await scanAll(wanted);

  // Filter before hydrating: the whole point of the two-phase scan is that
  // titles get resolved for ~30 rows, not ~1,200.
  let rows = sessions;
  if (!opts.includeEmpty) rows = rows.filter((s) => s.messageCount > 0);

  // cwd and branch come free from the structural pass, so those match across
  // the whole corpus. Only a title match needs hydration, so hydrate a bounded
  // recent slab for that and union the two — otherwise `convo kelpfarm` would
  // silently miss every session older than the slab.
  if (opts.query) {
    const q = opts.query.toLowerCase();
    const byPath = rows.filter((s) => [s.cwd, s.branch].some((f) => f?.toLowerCase().includes(q)));

    const slab = rows.slice(0, Math.max(opts.limit * 20, 400));
    await hydrate(wanted, slab);
    const byTitle = slab.filter((s) => s.title?.toLowerCase().includes(q));

    const seen = new Set(byPath.map((s) => s.id));
    rows = [...byPath, ...byTitle.filter((s) => !seen.has(s.id))].sort(
      (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    );
  }

  rows = rows.slice(0, opts.limit);
  await hydrate(wanted, rows);
  await markCwdExists(rows);

  if (opts.json) {
    out(
      `${JSON.stringify(
        {
          schemaVersion: 1,
          command: 'list',
          data: rows.map((s) => ({
            ...s,
            updatedAtIso: new Date(s.updatedAt).toISOString(),
          })),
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

  // Over ALL sessions, not just the displayed rows: a prefix printed here must
  // still be unambiguous when passed to `convo resume`.
  const short = abbreviate(sessions.map((s) => s.id));
  const idWidth = Math.max(2, ...rows.map((s) => (short.get(s.id) ?? '').length));
  const home = homedir();
  // Titles are model-generated or, on fallback, a whole pasted prompt. Cap to
  // the terminal so one row cannot flood the listing.
  const cols = process.stdout.columns ?? 100;
  const titleWidth = Math.max(24, cols - (7 + idWidth + 5 + 34 + 10));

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

export const filterByQuery = (sessions: readonly Session[], q: string): Session[] => {
  const needle = q.toLowerCase();
  return sessions.filter((s) =>
    [s.title, s.cwd, s.branch].some((f) => f?.toLowerCase().includes(needle)),
  );
};
