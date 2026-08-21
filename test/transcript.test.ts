import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readTurns } from '../src/transcript.ts';
import { renderMarkdown, scanSecrets, slug } from '../src/markdown.ts';
import { claudeHarness } from '../src/harness/claude.ts';
import { codexHarness } from '../src/harness/codex.ts';
import { makeStore, writeRaw, UUID_A, UUID_C } from './helpers.ts';
import { join } from 'node:path';

const claudeFixture = (store: ReturnType<typeof makeStore>): void => {
  const lines = [
    JSON.stringify({ type: 'user', cwd: '/tmp/project', gitBranch: 'main', message: { role: 'user', content: 'add retries' } }),
    JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'needs backoff' },
          { type: 'text', text: 'Adding exponential backoff.' },
          { type: 'tool_use', id: 'tu_1', name: 'Edit', input: { file: 'a.ts' } },
        ],
      },
    }),
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok, 1 edit' }] },
    }),
    // Injected context is not something a person wrote.
    JSON.stringify({ type: 'user', message: { role: 'user', content: '<system-reminder>ignore me</system-reminder>' } }),
    // Subagent chatter belongs to a different conversation.
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: 'subagent noise' } }),
    JSON.stringify({ type: 'ai-title', aiTitle: 'Add retry backoff', sessionId: UUID_A }),
  ];
  writeRaw(join(store.claude, '-tmp-project'), `${UUID_A}.jsonl`, `${lines.join('\n')}\n`);
};

test('claude transcript: prose, reasoning, and stitched tool output', async () => {
  const s = makeStore();
  claudeFixture(s);
  const h = claudeHarness(s.claude);
  const { sessions } = await h.scan();
  await h.hydrate(sessions, []);

  const turns = await readTurns(sessions[0]!, { tools: true });
  assert.equal(turns.length, 2, 'injected + sidechain records are excluded');
  assert.equal(turns[0]?.role, 'user');
  assert.equal(turns[0]?.text, 'add retries');
  assert.equal(turns[1]?.thinking, 'needs backoff');
  assert.equal(turns[1]?.tools[0]?.name, 'Edit');
  // The result arrives on a LATER record and must be stitched onto its call.
  assert.equal(turns[1]?.tools[0]?.output, 'ok, 1 edit');
});

test('--no-tools drops tool traffic but keeps the conversation', async () => {
  const s = makeStore();
  claudeFixture(s);
  const h = claudeHarness(s.claude);
  const { sessions } = await h.scan();
  const turns = await readTurns(sessions[0]!, { tools: false });
  assert.equal(turns.every((t) => t.tools.length === 0), true);
  assert.ok(turns.some((t) => t.text.includes('exponential backoff')));
});

test('tool payloads are capped so one result cannot dominate the export', async () => {
  const s = makeStore();
  const lines = [
    JSON.stringify({ type: 'user', cwd: '/tmp/project', message: { role: 'user', content: 'go' } }),
    JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { cmd: 'x'.repeat(50_000) } }] },
    }),
  ];
  writeRaw(join(s.claude, '-tmp-big'), `${UUID_A}.jsonl`, `${lines.join('\n')}\n`);
  const { sessions } = await claudeHarness(s.claude).scan();
  const turns = await readTurns(sessions[0]!, { tools: true, toolCap: 500 });
  assert.ok((turns[1]?.tools[0]?.input?.length ?? 0) <= 500);
  assert.equal(turns[1]?.tools[0]?.truncated, true);
});

test('codex transcript: user/agent turns and call_id-matched tool output', async () => {
  const s = makeStore();
  const meta = {
    type: 'session_meta',
    payload: { id: UUID_C, cwd: '/tmp/project', cli_version: '0.53.0', git: { branch: 'main' } },
  };
  const lines = [
    JSON.stringify(meta),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'compare the setups' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'agent_reasoning', text: 'looking' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'agent_reasoning', text: 'looking' } }), // re-emitted
    JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'They differ in X.' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: 'ls' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'a.ts' } }),
  ];
  writeRaw(join(s.codex, '2026', '08', '17'), `rollout-2026-08-17T13-34-47-${UUID_C}.jsonl`, `${lines.join('\n')}\n`);

  const h = codexHarness(s.codex);
  const { sessions } = await h.scan();
  await h.hydrate(sessions, []);
  const turns = await readTurns(sessions[0]!, { tools: true });

  assert.equal(turns[0]?.role, 'user');
  assert.equal(turns[0]?.text, 'compare the setups');
  const agent = turns[1]!;
  assert.equal(agent.role, 'assistant');
  assert.equal(agent.thinking, 'looking', 're-emitted reasoning must not duplicate');
  assert.equal(agent.tools[0]?.output, 'a.ts');
});

test('markdown carries front matter and a runnable resume line', async () => {
  const s = makeStore();
  claudeFixture(s);
  const h = claudeHarness(s.claude);
  const { sessions } = await h.scan();
  await h.hydrate(sessions, []);
  const md = renderMarkdown(sessions[0]!, await readTurns(sessions[0]!), 'ab12');

  assert.ok(md.startsWith('---\n'));
  assert.ok(md.includes(`id: ${UUID_A}`));
  assert.ok(md.includes('resume: "convo resume ab12"'));
  assert.ok(md.includes('# Add retry backoff'));
  assert.ok(md.includes('## user'));
});

test('content containing backticks cannot break out of its code fence', () => {
  const s = makeStore();
  const fence = '```\nnot really the end\n```';
  const lines = [
    JSON.stringify({ type: 'user', cwd: '/tmp/p', message: { role: 'user', content: 'go' } }),
    JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: fence }] },
    }),
  ];
  writeRaw(join(s.claude, '-tmp-fence'), `${UUID_A}.jsonl`, `${lines.join('\n')}\n`);
  return claudeHarness(s.claude)
    .scan()
    .then(async ({ sessions }) => {
      const md = renderMarkdown(sessions[0]!, await readTurns(sessions[0]!), 'ab12');
      assert.ok(md.includes('````'), 'fence must outgrow the content it wraps');
    });
});

test('secret scanning flags shapes without redacting them', () => {
  assert.deepEqual(scanSecrets('nothing to see'), []);
  assert.ok(scanSecrets('api_key = "abcdefghijklmnop1234"').includes('credential assignment'));
  assert.ok(scanSecrets(`[${Array.from({ length: 64 }, (_, i) => i).join(',')}]`).includes('keypair byte array'));
  assert.ok(scanSecrets('sk-abcdefghijklmnopqrst').includes('openai-style key'));
});

test('slugs stay filesystem-safe', () => {
  assert.equal(slug('Fix timelock account decoding!'), 'fix-timelock-account-decoding');
  assert.equal(slug('../../etc/passwd'), 'etc-passwd');
  assert.equal(slug(''), 'untitled');
});

test('a renamed conversation replaces its old file instead of duplicating it', async () => {
  const { runSync } = await import('../src/commands/sync.ts');
  const { mkdtempSync, mkdirSync, writeFileSync, readdirSync, utimesSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');

  const root = mkdtempSync(join(tmpdir(), 'convo-sync-'));
  const store = join(root, 'projects');
  const arch = join(root, 'archive');
  mkdirSync(join(store, '-tmp-proj'), { recursive: true });
  const file = join(store, '-tmp-proj', `${UUID_A}.jsonl`);

  const write = (title: string, when?: number): void => {
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'user', cwd: '/tmp/proj', message: { role: 'user', content: 'q' } }),
        JSON.stringify({ type: 'ai-title', aiTitle: title, sessionId: UUID_A }),
      ].join('\n') + '\n',
    );
    if (when) utimesSync(file, when, when);
  };
  const files = (): string[] => readdirSync(join(arch, 'claude', 'tmp-proj')).sort();
  const silent = { out: () => {}, err: () => {} };
  const sync = (): Promise<number> =>
    runSync([claudeHarness(store)], { dir: arch, tools: true, force: false, commit: false, json: false }, silent);

  write('first title');
  await sync();
  assert.equal(files().length, 1);

  // The harness refines the title, and later the conversation continues on a
  // different day. Both move the filename; neither is a new conversation.
  write('a much better title');
  await sync();
  assert.equal(files().length, 1, 'a retitled session must not leave an orphan');

  write('a much better title', Date.now() / 1000 + 90_000);
  await sync();
  assert.equal(files().length, 1, 'a later date must not leave an orphan');
  assert.ok(files()[0]?.endsWith(`-${UUID_A.replace(/-/g, '').slice(0, 8)}.md`));
});

test('a previous export under any older naming scheme is pruned', async () => {
  const { runSync } = await import('../src/commands/sync.ts');
  const { mkdtempSync, mkdirSync, writeFileSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');

  const root = mkdtempSync(join(tmpdir(), 'convo-legacy-'));
  const store = join(root, 'projects');
  const arch = join(root, 'archive');
  mkdirSync(join(store, '-tmp-proj'), { recursive: true });
  writeFileSync(
    join(store, '-tmp-proj', `${UUID_A}.jsonl`),
    [
      JSON.stringify({ type: 'user', cwd: '/tmp/proj', message: { role: 'user', content: 'q' } }),
      JSON.stringify({ type: 'ai-title', aiTitle: 'a title', sessionId: UUID_A }),
    ].join('\n') + '\n',
  );

  // An export written by an older version, under a naming scheme this one
  // would never produce. Only the id in its front matter identifies it.
  mkdirSync(join(arch, 'claude', 'tmp-proj'), { recursive: true });
  writeFileSync(
    join(arch, 'claude', 'tmp-proj', 'LEGACY-NAME.md'),
    `---\nharness: claude\nid: ${UUID_A}\n---\n\n# stale\n`,
  );

  const silent = { out: () => {}, err: () => {} };
  await runSync([claudeHarness(store)], { dir: arch, tools: true, force: false, commit: false, json: false }, silent);

  const files = readdirSync(join(arch, 'claude', 'tmp-proj'));
  assert.equal(files.length, 1, 'the legacy-named export must be removed');
  assert.ok(!files.includes('LEGACY-NAME.md'));
});
