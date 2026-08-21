import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { head, scanLines, tryParse } from '../jsonl.ts';
import { CONCURRENCY, pmap } from '../pmap.ts';
import { isValidId } from '../text.ts';
import { resolveBinary } from './binary.ts';
import { existsDir, existsDirSync } from './fs.ts';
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

    const files: string[] = [];
    const dirs = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const dir = join(root, d.name);
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        // Ignore the sibling <uuid>.settings.json files.
        if (!e.name.endsWith('.jsonl')) continue;
        if (e.isSymbolicLink()) {
          problems.push({
            harness: 'droid',
            file: join(dir, e.name),
            kind: 'symlink',
            detail: 'skipped',
          });
          continue;
        }
        if (e.isFile()) files.push(join(dir, e.name));
      }
    }

    const rows = await pmap(files, CONCURRENCY, async (file) => {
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
        titleSource: useSession ? 'session-title' : rawTitle ? 'first-user-message' : null,
        branch: null,
        updatedAt: st.mtimeMs,
        messageCount: 1,
        file,
        producerVersion: typeof rec.version === 'number' ? String(rec.version) : null,
      };
      return session;
    });

    for (const r of rows) if (r) sessions.push(r);
    return { sessions, problems };
  },

  async hydrate(sessions: Session[]): Promise<void> {
    // Line 1 already gave us the title; only confirm the session isn't empty.
    await pmap(sessions, CONCURRENCY, async (s) => {
      const got = await scanLines<boolean>(s.file, (line) =>
        line.includes('"type":"message"') ? true : undefined,
      );
      s.messageCount = got ? 1 : 0;
    });
  },

  spawnSpec: ({ id, cwd }): SpawnSpec => ({
    bin: resolveBinary('droid', binOverride) ?? 'droid',
    args: ['--resume', id],
    cwd,
  }),
});
