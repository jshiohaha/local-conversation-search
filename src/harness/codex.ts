import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { head, lastLineContaining, scanLines, tryParse } from '../jsonl.ts';
import { CONCURRENCY, pmap } from '../pmap.ts';
import { isValidId } from '../text.ts';
import { resolveBinary } from './binary.ts';
import { existsDir, existsDirSync } from './fs.ts';
import { perFile, perFileVoid } from './guard.ts';
import type { Harness, Problem, ScanResult, Session, SpawnSpec } from '../types.ts';

/**
 * Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl
 *
 * Date-partitioned, so there is no directory shortcut to a project — cwd has to
 * come out of every file. That is why the structural pass reads only 1KB.
 */
const ROLLOUT = /^rollout-.*-([0-9a-f-]{36})\.jsonl$/i;

export const codexHarness = (
  root: string,
  opts: { archiveRoot?: string; indexFile?: string; binOverride?: string } = {},
): Harness => ({
  name: 'codex',

  detect: () => ({
    storeRoot: root,
    storePresent: existsDirSync(root),
    binary: resolveBinary('codex', opts.binOverride),
  }),

  async scan(): Promise<ScanResult> {
    const sessions: Session[] = [];
    const problems: Problem[] = [];

    const files: string[] = [];
    for (const r of [root, opts.archiveRoot].filter((x): x is string => Boolean(x))) {
      if (await existsDir(r)) await collect(r, files, problems, 0);
    }

    const rows = await pmap(files, CONCURRENCY, (file) =>
      perFile('codex', file, problems, async () => {
      const m = ROLLOUT.exec(file.slice(file.lastIndexOf('/') + 1));
      const fileId = m?.[1];
      if (!fileId || !isValidId(fileId)) {
        problems.push({ harness: 'codex', file, kind: 'bad-id', detail: fileId ?? '(none)' });
        return null;
      }
      const st = await stat(file);
      if (st.size === 0) {
        problems.push({ harness: 'codex', file, kind: 'empty', detail: 'zero bytes' });
        return null;
      }

      // Line 1 is session_meta but is NOT small: it carries base_instructions,
      // so p50 is 15KB and max is 47KB. The fields we need sit at the very
      // front though — id at max byte offset 125, cwd at max 322 — so a 1KB
      // window is enough, and extracting by byte scan avoids parsing 47KB of
      // JSON we do not want. Verified 961/961 against a full parse of line 1.
      const buf = await head(file, 1024);
      // Bound to line 1. Without this, extract() walks into line 2 and pulls a
      // response_item's id, which then fails the cross-check below and drops
      // the session with a misleading "forged id" diagnostic.
      const nl = buf.indexOf(0x0a);
      const text = buf.toString('utf8', 0, nl === -1 ? buf.length : nl);
      const id = extract(text, 'id') ?? fileId;
      const cwd = extract(text, 'cwd');

      // Cross-check: a mismatch means the file is not what its name claims.
      if (!isValidId(id) || id !== fileId) {
        problems.push({
          harness: 'codex',
          file,
          kind: 'bad-id',
          detail: `in-file id ${id} != filename ${fileId}`,
        });
        return null;
      }
      if (!cwd) {
        problems.push({ harness: 'codex', file, kind: 'no-cwd', detail: 'no cwd on line 1' });
      }

      const session: Session = {
        harness: 'codex',
        id,
        cwd,
        cwdExists: false,
        title: null,
        titleSource: null,
        branch: null, // git.branch sits after base_instructions; deferred to hydrate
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
    // session_index.jsonl looks like exactly the index we want, but it holds 94
    // rows against 961 sessions. Only ever an overlay for titles.
    const names = await threadNames(opts.indexFile);

    await pmap(sessions, CONCURRENCY, (s) =>
      perFileVoid('codex', s.file, problems, async () => {
      if (s.titleSource !== null && s.branch !== null) return; // idempotent
      const named = names.get(s.id);
      if (named) {
        s.title = named;
        s.titleSource = 'thread-name';
      }

      // Branch: the LAST git.branch record wins (sessions switch branches
      // mid-run). Searching backwards in byte space finds it without decoding
      // the file — the same trick the claude adapter uses for ai-title, and the
      // difference between a corpus-wide query taking 1.5s and well under 1s.
      const branchLine = await lastLineContaining(s.file, '"branch"');
      const bRec = branchLine ? tryParse(branchLine) : null;
      const bPay = bRec?.payload as { git?: { branch?: unknown } } | undefined;
      if (typeof bPay?.git?.branch === 'string' && bPay.git.branch) s.branch = bPay.git.branch;

      // Title: reaching the first user message costs p50 40KB, p95 237KB, max
      // 1.4MB, and 8% of files have none at all — so stop at the first hit.
      const text = await scanLines<string>(s.file, (line) => {
        const rec = tryParse(line);
        if (!rec || rec.type !== 'event_msg') return undefined;
        const p = rec.payload as { type?: unknown; message?: unknown } | undefined;
        if (p?.type !== 'user_message') return undefined;
        return typeof p.message === 'string' ? p.message : undefined;
      });

      s.hasUserMessage = text !== undefined;
      if (!s.title && text) {
        s.title = text;
        s.titleSource = 'first-user-message';
      }
      }),
    );
  },

  spawnSpec: ({ id, cwd }): SpawnSpec => ({
    // codex also has a global -C/--cd, but setting cwd on the child is what
    // works uniformly across all three harnesses, so use only that.
    bin: resolveBinary('codex', opts.binOverride) ?? 'codex',
    args: ['resume', id],
    cwd,
  }),
});

/** Fixed-depth walk: root/YYYY/MM/DD/file. Never unbounded. */
const collect = async (
  dir: string,
  out: string[],
  problems: Problem[],
  depth: number,
): Promise<void> => {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isSymbolicLink()) {
      problems.push({ harness: 'codex', file: p, kind: 'symlink', detail: 'skipped' });
      continue;
    }
    if (e.isDirectory() && depth < 3) await collect(p, out, problems, depth + 1);
    else if (e.isFile() && ROLLOUT.test(e.name)) out.push(p);
  }
};

/**
 * Pull a scalar string field out of raw JSON text without parsing the whole
 * record. Only used on the 1KB structural window, where the target fields are
 * always present and always shallow.
 */
const extract = (text: string, key: string): string | null => {
  const needle = `"${key}":`;
  const at = text.indexOf(needle);
  if (at === -1) return null;
  let i = at + needle.length;
  while (i < text.length && text[i] === ' ') i++;
  if (text[i] !== '"') return null;
  i++;
  let out = '';
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '\\') {
      const nxt = text[i + 1];
      if (nxt === '"' || nxt === '\\') {
        out += nxt;
        i += 2;
        continue;
      }
      // Any other escape means this is not the simple scalar we assumed.
      return null;
    }
    if (ch === '"') return out;
    out += ch;
    i++;
  }
  return null;
};

const threadNames = async (indexFile?: string): Promise<Map<string, string>> => {
  const out = new Map<string, string>();
  if (!indexFile) return out;
  const text = await readFile(indexFile, 'utf8').catch(() => '');
  for (const line of text.split('\n')) {
    if (!line) continue;
    const rec = tryParse(line);
    const id = rec?.id;
    const name = rec?.thread_name;
    if (typeof id === 'string' && typeof name === 'string' && name.trim()) {
      out.set(id, name.replace(/\*\*/g, '').trim());
    }
  }
  return out;
};
