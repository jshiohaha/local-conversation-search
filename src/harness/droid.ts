import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { head, lastLineContaining, tryParse } from '../jsonl.ts';
import { CONCURRENCY, pmap } from '../pmap.ts';
import { isValidId } from '../text.ts';
import { resolveBinary } from './binary.ts';
import { existsDir, existsDirSync, listJsonlDepth1 } from './fs.ts';
import { perFile, perFileVoid } from './guard.ts';
import type { Harness, Problem, ScanResult, Session, SpawnSpec } from '../types.ts';

/**
 * Droid (Factory): ~/.factory/sessions/<munged-cwd>/<uuid>.jsonl
 *
 * The cheapest of the three — line 1 is a session_start record carrying id,
 * cwd, and both title fields. Same lossy directory munging as Claude, so cwd
 * still comes from inside the file.
 */
export const droidHarness = (root: string, binOverride?: string): Harness => ({
  name: 'droid',

  detect: () => ({
    storeRoot: root,
    storePresent: existsDirSync(root),
    binary: resolveBinary('droid', binOverride),
  }),

  async scan(): Promise<ScanResult> {
    const sessions: Session[] = [];
    const problems: Problem[] = [];
    if (!(await existsDir(root))) return { sessions, problems };

    const files = await listJsonlDepth1(root, 'droid', problems);

    const rows = await pmap(files, CONCURRENCY, (file) =>
      perFile('droid', file, problems, async () => {
      const fileId = basename(file, '.jsonl');
      if (!isValidId(fileId)) {
        problems.push({ harness: 'droid', file, kind: 'bad-id', detail: fileId });
        return null;
      }
      const st = await stat(file);
      if (st.size === 0) {
        problems.push({ harness: 'droid', file, kind: 'empty', detail: 'zero bytes' });
        return null;
      }

      const buf = await head(file, 8192);
      const nl = buf.indexOf(0x0a);
      const rec = tryParse(buf.toString('utf8', 0, nl === -1 ? buf.length : nl));
      if (!rec || rec.type !== 'session_start') {
        problems.push({
          harness: 'droid',
          file,
          kind: 'unparseable',
          detail: 'line 1 is not session_start',
        });
        return null;
      }

      const id = typeof rec.id === 'string' ? rec.id : fileId;
      if (!isValidId(id) || id !== fileId) {
        problems.push({
          harness: 'droid',
          file,
          kind: 'bad-id',
          detail: `in-file id ${id} != filename ${fileId}`,
        });
        return null;
      }

      const cwd = typeof rec.cwd === 'string' ? rec.cwd : null;
      if (!cwd) {
        problems.push({ harness: 'droid', file, kind: 'no-cwd', detail: 'no cwd on line 1' });
      }

      // sessionTitle is the deliberate one; "New Session" is its placeholder.
      const sessionTitle = typeof rec.sessionTitle === 'string' ? rec.sessionTitle : '';
      const rawTitle = typeof rec.title === 'string' ? rec.title : '';
      const useSession = sessionTitle && sessionTitle !== 'New Session';

      const session: Session = {
        harness: 'droid',
        id,
        cwd,
        cwdExists: false,
        title: useSession ? sessionTitle : rawTitle || null,
        // Both come from the session_start record, not from a message: `title`
        // is a stored, pre-truncated summary, so labelling it as the first user
        // message would be a false provenance claim.
        titleSource: useSession ? 'session-title' : rawTitle ? 'session-title' : null,
        branch: null,
        updatedAt: st.mtimeMs,
        hasUserMessage: false, // resolved during hydration
        file,
      };
      return session;
      }),
    );

    return { sessions: rows.filter((r): r is Session => r !== null), problems };
  },

  async hydrate(sessions: Session[], problems: Problem[]): Promise<void> {
    // Line 1 already gave us the title; only confirm the session isn't empty.
    // A byte-space search beats scanLines here: it answers the same yes/no
    // question without decoding up to 4MB of UTF-8 per file.
    await pmap(sessions, CONCURRENCY, (s) =>
      perFileVoid('droid', s.file, problems, async () => {
        s.hasUserMessage = (await lastLineContaining(s.file, '"type":"message"')) !== null;
      }),
    );
  },

  spawnSpec: ({ id, cwd }): SpawnSpec => ({
    bin: resolveBinary('droid', binOverride) ?? 'droid',
    args: ['--resume', id],
    cwd,
  }),
});
