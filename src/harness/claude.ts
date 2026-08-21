import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { lastLineContaining, scanLines, tryParse } from '../jsonl.ts';
import { CONCURRENCY, pmap } from '../pmap.ts';
import { isValidId } from '../text.ts';
import { resolveBinary } from './binary.ts';
import { existsDir, existsDirSync } from './fs.ts';
import type { Harness, Problem, ScanResult, Session, SpawnSpec } from '../types.ts';

/**
 * Claude Code: ~/.claude/projects/<munged-cwd>/<uuid>.jsonl
 *
 * The directory name is a lossy encoding of the cwd (both /a/foo/bar and
 * /a/foo-bar become -a-foo-bar), so cwd is always read from inside the file.
 */
export const claudeHarness = (root: string, binOverride?: string): Harness => ({
  name: 'claude',

  detect: () => ({
    storeRoot: root,
    storePresent: existsDirSync(root),
    binary: resolveBinary('claude', binOverride),
  }),

  async scan(): Promise<ScanResult> {
    const sessions: Session[] = [];
    const problems: Problem[] = [];
    if (!(await existsDir(root))) return { sessions, problems };

    const files = await listSessionFiles(root, problems);

    const rows = await pmap(files, CONCURRENCY, async (file) => {
      const id = basename(file, '.jsonl');
      if (!isValidId(id)) {
        problems.push({ harness: 'claude', file, kind: 'bad-id', detail: id });
        return null;
      }
      const st = await stat(file);
      if (st.size === 0) {
        problems.push({ harness: 'claude', file, kind: 'empty', detail: 'zero bytes' });
        return null;
      }
      // cwd sits on the first record that carries one, near the top of the file.
      const meta = await firstCwd(file);
      if (!meta.parsedAnything) {
        // Whitespace, binary junk, or a wholly different format. Not a session
        // whose cwd we failed to find — a file that is not a session at all.
        problems.push({ harness: 'claude', file, kind: 'unparseable', detail: 'no usable records' });
        return null;
      }
      if (!meta.cwd) {
        // Listed and marked, not dropped: the title is still the answer to
        // "where did I fix this?", even when resume cannot act on it.
        problems.push({ harness: 'claude', file, kind: 'no-cwd', detail: 'no cwd in file' });
      }
      const session: Session = {
        harness: 'claude',
        id,
        cwd: meta.cwd,
        cwdExists: false,
        title: null,
        titleSource: null,
        branch: meta.branch,
        updatedAt: st.mtimeMs,
        messageCount: meta.sawUserMessage ? 1 : 0,
        file,
        producerVersion: null,
      };
      return session;
    });

    for (const r of rows) if (r) sessions.push(r);
    return { sessions, problems };
  },

  async hydrate(sessions: Session[]): Promise<void> {
    await pmap(sessions, CONCURRENCY, async (s) => {
      // ai-title is re-emitted as the title is refined and the last one wins.
      // Searching raw bytes backwards costs 8ms across the corpus versus 238ms
      // for a full read, with an identical answer on all 158 titled sessions.
      const line = await lastLineContaining(s.file, '"ai-title"');
      const rec = line ? tryParse(line) : null;
      const aiTitle = rec && typeof rec.aiTitle === 'string' ? rec.aiTitle : null;
      if (aiTitle) {
        s.title = aiTitle;
        s.titleSource = 'ai-title';
        return;
      }
      const lastLine = await lastLineContaining(s.file, '"last-prompt"');
      const lastRec = lastLine ? tryParse(lastLine) : null;
      const lastPrompt =
        lastRec && typeof lastRec.lastPrompt === 'string' ? lastRec.lastPrompt : null;
      if (lastPrompt) {
        s.title = lastPrompt;
        s.titleSource = 'last-prompt';
        return;
      }
      const first = await firstUserText(s.file);
      if (first) {
        s.title = first;
        s.titleSource = 'first-user-message';
      }
    });
  },

  spawnSpec: ({ id, cwd }): SpawnSpec => ({
    // Claude Code has no working-directory flag: --add-dir adds *additional*
    // roots, but session lookup keys off the process cwd. Setting cwd on the
    // child is the one mechanism that works for all three harnesses.
    bin: resolveBinary('claude', binOverride) ?? 'claude',
    args: ['--resume', id],
    cwd,
  }),
});

/**
 * Depth-1 only. Subagent transcripts live at <munged>/<uuid>/subagents/agent-*.jsonl
 * — 54 files here, with a different schema, no ai-title, and ids that
 * `claude --resume` rejects. Not recursing excludes them structurally.
 */
const listSessionFiles = async (root: string, problems: Problem[]): Promise<string[]> => {
  const out: string[] = [];
  const dirs = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = join(root, d.name);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.name.endsWith('.jsonl')) continue;
      if (e.isSymbolicLink()) {
        problems.push({
          harness: 'claude',
          file: join(dir, e.name),
          kind: 'symlink',
          detail: 'symlinked session file skipped',
        });
        continue;
      }
      if (e.isFile()) out.push(join(dir, e.name));
    }
  }
  return out;
};

type Meta = {
  cwd: string | null;
  branch: string | null;
  sawUserMessage: boolean;
  /** False means the file yielded no usable record at all — junk, not a session. */
  parsedAnything: boolean;
};

/** Structural pass: read only far enough to find cwd. */
const firstCwd = async (file: string): Promise<Meta> => {
  let parsedAnything = false;
  const got = await scanLines<Meta>(file, (line) => {
    const rec = tryParse(line);
    if (!rec) return undefined;
    parsedAnything = true;
    if (typeof rec.cwd !== 'string') return undefined;
    return {
      cwd: rec.cwd,
      branch: typeof rec.gitBranch === 'string' && rec.gitBranch ? rec.gitBranch : null,
      sawUserMessage: true,
      parsedAnything: true,
    };
  }, 512 * 1024);
  return got ?? { cwd: null, branch: null, sawUserMessage: false, parsedAnything };
};

const firstUserText = async (file: string): Promise<string | null> => {
  const got = await scanLines<string>(file, (line) => {
    const rec = tryParse(line);
    if (!rec || rec.type !== 'user' || rec.isSidechain === true) return undefined;
    const msg = rec.message as { content?: unknown } | undefined;
    const c = msg?.content;
    if (typeof c === 'string' && c.trim()) return c;
    if (Array.isArray(c)) {
      for (const part of c) {
        const t = (part as { text?: unknown }).text;
        if (typeof t === 'string' && t.trim()) return t;
      }
    }
    return undefined;
  });
  return got ?? null;
};
