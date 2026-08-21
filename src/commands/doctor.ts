import { scanAll } from '../harness/index.ts';
import { EXIT } from '../exit.ts';
import { out } from '../io.ts';
import { sanitizeCell } from '../text.ts';
import type { Harness } from '../types.ts';

/**
 * The only place the safety invariants become visible: which stores were found,
 * which binaries resolved to where, and every file that could not be read.
 */
export const runDoctor = async (
  harnesses: readonly Harness[],
  json: boolean,
): Promise<number> => {
  const { sessions, problems } = await scanAll(harnesses);

  const report = harnesses.map((h) => {
    const d = h.detect();
    const mine = sessions.filter((s) => s.harness === h.name);
    return {
      harness: h.name,
      storeRoot: d.storeRoot,
      storePresent: d.storePresent,
      binary: d.binary,
      sessions: mine.length,
      withoutCwd: mine.filter((s) => !s.cwd).length,
      problems: problems.filter((p) => p.harness === h.name).length,
    };
  });

  if (json) {
    out(
      `${JSON.stringify(
        { schemaVersion: 1, command: 'doctor', data: report, warnings: problems },
        null,
        2,
      )}\n`,
    );
    return EXIT.OK;
  }

  for (const r of report) {
    out(`${r.harness}\n`);
    out(`  store     ${r.storeRoot}${r.storePresent ? '' : '  (not present)'}\n`);
    // Store presence and binary presence are separate: a populated store with
    // no binary still lists, it just cannot resume.
    out(`  binary    ${r.binary ?? '(not on PATH — listing works, resume does not)'}\n`);
    out(`  sessions  ${r.sessions}\n`);
    if (r.withoutCwd) out(`  no cwd    ${r.withoutCwd}\n`);
    if (r.problems) out(`  problems  ${r.problems}\n`);
  }

  if (problems.length) {
    out(`\nproblems (${problems.length}):\n`);
    for (const p of problems.slice(0, 50)) {
      // Path and error class only — never the offending line's content.
      out(`  ${p.harness}  ${p.kind}  ${sanitizeCell(p.file)}  ${sanitizeCell(p.detail)}\n`);
    }
    if (problems.length > 50) out(`  … and ${problems.length - 50} more\n`);
  }

  return EXIT.OK;
};
