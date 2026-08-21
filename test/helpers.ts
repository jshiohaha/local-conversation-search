import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type Store = {
  dir: string;
  claude: string;
  codex: string;
  droid: string;
};

/** A fixture tree. Roots are injected, so no monkeypatching of homedir(). */
export const makeStore = (): Store => {
  const dir = mkdtempSync(join(tmpdir(), 'convo-test-'));
  const claude = join(dir, 'claude', 'projects');
  const codex = join(dir, 'codex', 'sessions');
  const droid = join(dir, 'factory', 'sessions');
  for (const p of [claude, codex, droid]) mkdirSync(p, { recursive: true });
  return { dir, claude, codex, droid };
};

export const UUID_A = '9c207abc-10a2-4d34-bff2-8911717c033b';
export const UUID_B = '3f1e88aa-1111-4222-8333-444455556666';
export const UUID_C = '01a010ca-46ce-7e42-ad5f-a8eebdf5acad';

export const writeClaudeSession = (
  store: Store,
  opts: {
    id?: string;
    cwd?: string;
    project?: string;
    aiTitle?: string;
    lastPrompt?: string;
    userText?: string;
    branch?: string;
    padLines?: number;
    trailingNewline?: boolean;
  } = {},
): string => {
  const id = opts.id ?? UUID_A;
  const cwd = opts.cwd ?? '/tmp/project';
  const dir = join(store.claude, opts.project ?? `-tmp-project`);
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  lines.push(JSON.stringify({ type: 'mode', mode: 'normal', sessionId: id }));
  if (opts.userText !== undefined) {
    lines.push(
      JSON.stringify({
        type: 'user',
        isSidechain: false,
        cwd,
        gitBranch: opts.branch ?? 'main',
        sessionId: id,
        message: { role: 'user', content: opts.userText },
      }),
    );
  } else {
    lines.push(JSON.stringify({ type: 'system', cwd, gitBranch: opts.branch ?? 'main' }));
  }
  // Push the title far from the top so a naive head-read would miss it.
  for (let i = 0; i < (opts.padLines ?? 0); i++) {
    lines.push(JSON.stringify({ type: 'assistant', filler: 'x'.repeat(200), n: i }));
  }
  if (opts.lastPrompt) {
    lines.push(JSON.stringify({ type: 'last-prompt', lastPrompt: opts.lastPrompt, sessionId: id }));
  }
  if (opts.aiTitle) {
    lines.push(JSON.stringify({ type: 'ai-title', aiTitle: 'STALE TITLE', sessionId: id }));
    lines.push(JSON.stringify({ type: 'assistant', filler: 'y'.repeat(100) }));
    // The LAST ai-title wins.
    lines.push(JSON.stringify({ type: 'ai-title', aiTitle: opts.aiTitle, sessionId: id }));
  }
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, lines.join('\n') + (opts.trailingNewline === false ? '' : '\n'));
  return file;
};

/** Subagent transcripts, which are NOT resumable sessions. */
export const writeClaudeSubagent = (store: Store, project = '-tmp-project'): string => {
  const dir = join(store.claude, project, UUID_A, 'subagents');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'agent-a1d4cb8d2dc116a53.jsonl');
  writeFileSync(
    file,
    `${JSON.stringify({ isSidechain: true, agentId: 'a1d4cb8d2dc116a53', type: 'user', cwd: '/tmp/project' })}\n`,
  );
  return file;
};

export const writeCodexSession = (
  store: Store,
  opts: {
    id?: string;
    cwd?: string;
    userMessage?: string;
    branch?: string;
    bloat?: number;
    cliVersion?: string;
  } = {},
): string => {
  const id = opts.id ?? UUID_C;
  const dir = join(store.codex, '2026', '08', '17');
  mkdirSync(dir, { recursive: true });
  const meta = {
    timestamp: '2026-08-17T13:34:47.000Z',
    type: 'session_meta',
    payload: {
      id,
      timestamp: '2026-08-17T13:34:47.000Z',
      cwd: opts.cwd ?? '/tmp/project',
      originator: 'codex_cli',
      cli_version: opts.cliVersion ?? '0.53.0',
      // Real line 1 carries base_instructions and runs to ~15KB p50 / 47KB max;
      // id and cwd stay at the front, which is what the 1KB read relies on.
      base_instructions: 'z'.repeat(opts.bloat ?? 20000),
      git: { branch: opts.branch ?? 'main' },
    },
  };
  const lines = [JSON.stringify(meta)];
  if (opts.userMessage) {
    lines.push(
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: opts.userMessage },
      }),
    );
  }
  const file = join(dir, `rollout-2026-08-17T13-34-47-${id}.jsonl`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
};

export const writeDroidSession = (
  store: Store,
  opts: { id?: string; cwd?: string; title?: string; sessionTitle?: string } = {},
): string => {
  const id = opts.id ?? UUID_B;
  const dir = join(store.droid, '-tmp-project');
  mkdirSync(dir, { recursive: true });
  const lines = [
    JSON.stringify({
      type: 'session_start',
      id,
      title: opts.title ?? 'do the thing',
      sessionTitle: opts.sessionTitle ?? 'New Session',
      cwd: opts.cwd ?? '/tmp/project',
      version: 2,
    }),
    JSON.stringify({ type: 'message', id: 'm1' }),
  ];
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  // The sibling settings file must be ignored.
  writeFileSync(join(dir, `${id}.settings.json`), '{"model":"x"}');
  return file;
};

export const writeRaw = (dir: string, name: string, content: string | Buffer): string => {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, content);
  return file;
};

export const link = (target: string, linkPath: string): void => {
  try {
    symlinkSync(target, linkPath);
  } catch {
    /* platforms without symlink permission */
  }
};

export const roots = (s: Store) => ({ claude: s.claude, codex: s.codex, droid: s.droid });
