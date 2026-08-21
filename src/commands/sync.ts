import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { hydrateAll, scanAll } from '../harness/index.ts';
import { head } from '../jsonl.ts';
import { renderMarkdown, scanSecrets, slug } from '../markdown.ts';
import { readTurns } from '../transcript.ts';
import { abbreviate, sanitizeCell, shortenPath } from '../text.ts';
import { CONCURRENCY, pmap } from '../pmap.ts';
import { EXIT } from '../exit.ts';
import { err, out } from '../io.ts';
import type { Harness, Session } from '../types.ts';

const run = promisify(execFile);

export type SyncOptions = {
  dir: string;
  tools: boolean;
  force: boolean;
  commit: boolean;
  json: boolean;
};

/**
 * Where output goes. Injectable so tests can assert on it without reaching for
 * process.stdout — monkeypatching that swallows the test reporter's own output
 * and silently hides passing tests.
 */
export type Sink = { out: (s: string) => void; err: (s: string) => void };
const consoleSink: Sink = { out, err };

export const defaultArchiveDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CONVO_ARCHIVE ?? join(env.HOME ?? homedir(), 'conversations');

/**
 * Export every conversation to a central directory as markdown.
 *
 * Incremental by mtime: a session whose store file has not changed since its
 * export was written is skipped, so this is cheap to re-run and idempotent.
 */
export const runSync = async (
  harnesses: readonly Harness[],
  opts: SyncOptions,
  sink: Sink = consoleSink,
): Promise<number> => {
  const { sessions, problems } = await scanAll(harnesses);
  await hydrateAll(harnesses, sessions, problems);

  const short = abbreviate(sessions.map((s) => s.id));
  const home = homedir();
  await mkdir(opts.dir, { recursive: true });
  await ensureRepo(opts.dir);
  const existing = await indexArchive(opts.dir);

  // Any file carrying this session id under a name that has since moved is a
  // previous export, not a second conversation.
  const dropStale = async (s: Session, keep: string): Promise<string[]> => {
    const gone: string[] = [];
    for (const old of existing.get(s.id) ?? []) {
      if (old === keep) continue;
      await rm(join(opts.dir, old), { force: true });
      gone.push(old);
    }
    return gone;
  };

  type Result = { path: string; written: boolean; bytes: number; secrets: string[]; pruned: string[] };

  const results = await pmap(sessions, CONCURRENCY, async (s): Promise<Result | null> => {
    const rel = archivePath(s, home);
    const abs = join(opts.dir, rel);
    try {
      if (!opts.force && (await stat(abs)).mtimeMs >= s.updatedAt) {
        // Unchanged, but an older export may still sit under a stale name.
        return { path: rel, written: false, bytes: 0, secrets: [], pruned: await dropStale(s, rel) };
      }
    } catch {
      /* not exported yet */
    }
    try {
      const turns = await readTurns(s, { tools: opts.tools });
      if (turns.length === 0) return null;
      const md = renderMarkdown(s, turns, short.get(s.id) ?? s.id.slice(0, 8));
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, md, { mode: 0o600 });
      return {
        path: rel,
        written: true,
        bytes: md.length,
        secrets: scanSecrets(md),
        pruned: await dropStale(s, rel),
      };
    } catch (e) {
      problems.push({
        harness: s.harness,
        file: s.file,
        kind: 'unreadable',
        detail: `export: ${(e as NodeJS.ErrnoException).code ?? String(e)}`,
      });
      return null;
    }
  });

  const ok = results.filter((r): r is Result => r !== null);
  const written = ok.filter((r) => r.written);
  const pruned = ok.flatMap((r) => r.pruned);
  const flagged = written.filter((r) => r.secrets.length > 0);
  const bytes = written.reduce((a, r) => a + r.bytes, 0);

  if (opts.json) {
    sink.out(
      `${JSON.stringify(
        {
          schemaVersion: 1,
          command: 'sync',
          data: {
            dir: opts.dir,
            exported: written.length,
            skipped: ok.length - written.length,
            bytes,
            pruned,
            flagged: flagged.map((f) => ({ path: f.path, matched: f.secrets })),
          },
          warnings: problems,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    sink.out(
      `${written.length} exported, ${ok.length - written.length} unchanged` +
        (pruned.length ? `, ${pruned.length} renamed` : '') +
        ` — ${(bytes / 1e6).toFixed(1)} MB into ${opts.dir}\n`,
    );
  }

  // Warned, never redacted — that is the configured behaviour. Listed
  // individually so each one can actually be dealt with.
  if (flagged.length) {
    sink.err(`\n⚠ ${flagged.length} exported conversation(s) contain secret-shaped strings:\n`);
    for (const f of flagged.slice(0, 25)) {
      sink.err(`   ${sanitizeCell(f.path)}\n      ${f.secrets.join(', ')}\n`);
    }
    if (flagged.length > 25) sink.err(`   … and ${flagged.length - 25} more\n`);
    sink.err(`\n  These are now on disk in ${opts.dir}. Review before committing —\n`);
    sink.err(`  secrets are hard to remove from git history once pushed.\n`);
  }
  if (problems.length) sink.err(`${problems.length} session(s) could not be read — run \`convo doctor\`\n`);

  if (opts.commit && written.length) await commitAll(opts.dir, written.length, sink);
  return EXIT.OK;
};

/**
 * `<harness>/<project>/<date>-<title>-<stem>.md` — browsable and greppable.
 *
 * The stem is the first 8 characters of the session id, NOT the display
 * abbreviation: the display one lengthens as the corpus grows, which would
 * rename every affected file on some future sync.
 */
const archivePath = (s: Session, home: string): string => {
  const project = s.cwd ? slug(shortenPath(s.cwd, home).replace(/\//g, '-'), 70) : 'unknown';
  const date = new Date(s.updatedAt).toISOString().slice(0, 10);
  return join(s.harness, project, `${date}-${slug(s.title ?? 'untitled', 50)}-${stem(s)}.md`);
};

const stem = (s: Session): string => s.id.replace(/-/g, '').slice(0, 8);

/**
 * Map every already-exported file to the session id in its front matter.
 *
 * Pruning by filename cannot work: the name encodes the title and the date,
 * both of which move between syncs, and an earlier version of this command
 * used a different suffix entirely. The id inside the file is the only stable
 * identity, so the index is built from that — which also keeps the prune
 * correct across any future naming change.
 */
const indexArchive = async (archive: string): Promise<Map<string, string[]>> => {
  const byId = new Map<string, string[]>();

  const walk = async (rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(join(archive, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const child = rel ? join(rel, e.name) : e.name;
      if (e.isDirectory()) {
        await walk(child);
      } else if (e.name.endsWith('.md')) {
        const id = await idOf(join(archive, child));
        if (!id) continue;
        const list = byId.get(id);
        if (list) list.push(child);
        else byId.set(id, [child]);
      }
    }
  };

  await walk('');
  return byId;
};

/** Front matter sits in the first few lines; the body is never read. */
const idOf = async (file: string): Promise<string | null> => {
  const buf = await head(file, 512).catch(() => null);
  if (!buf) return null;
  const m = /^id:\s*(\S+)\s*$/m.exec(buf.toString('utf8'));
  return m?.[1] ?? null;
};


const git = async (dir: string, ...args: string[]): Promise<string> => {
  const { stdout } = await run('git', ['-C', dir, ...args]);
  return stdout;
};

/**
 * Initialise the archive as a repo, and refuse to push it.
 *
 * The archive holds full tool output, which is where essentially all the
 * secret-shaped material on this machine lives. The hook is a safety net
 * against an accidental publish, not a policy — delete
 * .git/hooks/pre-push to remove it.
 */
const ensureRepo = async (dir: string): Promise<void> => {
  try {
    await git(dir, 'rev-parse', '--git-dir');
  } catch {
    await git(dir, 'init', '-q');
    await writeFile(
      join(dir, '.gitignore'),
      '# nothing ignored yet — this archive is intentionally complete\n',
    );
    await writeFile(
      join(dir, 'README.md'),
      [
        '# conversations',
        '',
        'Exported by `convo sync`. One markdown file per conversation, including tool',
        'calls and their output.',
        '',
        '**This archive contains full tool output**, which on a real machine includes',
        'file contents, environment dumps, and credential-shaped strings. It has no',
        'remote, and a `pre-push` hook blocks adding one by accident. Remove',
        '`.git/hooks/pre-push` if you decide otherwise.',
        '',
        'Regenerate: `convo sync`  ·  Rebuild everything: `convo sync --force`',
        '',
      ].join('\n'),
    );
  }

  const hook = join(dir, '.git', 'hooks', 'pre-push');
  try {
    await readFile(hook);
  } catch {
    await mkdir(dirname(hook), { recursive: true });
    await writeFile(
      hook,
      [
        '#!/bin/sh',
        '# Installed by `convo sync`.',
        '# This archive contains full tool output from AI coding sessions, including',
        '# file contents and credential-shaped strings. Pushing it publishes them.',
        'echo "convo: refusing to push the conversation archive." >&2',
        'echo "  It contains full tool output from your sessions." >&2',
        'echo "  Remove .git/hooks/pre-push if you really mean to." >&2',
        'exit 1',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
  }
};

const commitAll = async (dir: string, n: number, sink: Sink): Promise<void> => {
  try {
    await git(dir, 'add', '-A');
    const status = await git(dir, 'status', '--porcelain');
    if (!status.trim()) return;
    await git(dir, 'commit', '-q', '-m', `sync: ${n} conversation(s)`);
    sink.out(`committed ${n} conversation(s) in ${dir}\n`);
  } catch (e) {
    sink.err(`convo: could not commit archive: ${(e as Error).message}\n`);
  }
};
