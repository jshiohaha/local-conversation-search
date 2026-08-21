import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { chmodSync } from 'node:fs';

import { claudeHarness } from '../src/harness/claude.ts';
import { codexHarness } from '../src/harness/codex.ts';
import { resolveBinary } from '../src/harness/binary.ts';
import { abbreviate, sanitizeCell } from '../src/text.ts';
import { makeStore, writeClaudeSession, writeCodexSession, writeRaw, UUID_A, UUID_C } from './helpers.ts';

/**
 * Regressions from the implementation review. Each of these reproduced a real
 * defect against the live corpus before it was fixed.
 */

test('one unreadable file degrades one session, not the whole harness', async () => {
  const s = makeStore();
  for (let i = 0; i < 5; i++) {
    writeClaudeSession(s, {
      id: `0000000${i}-1111-4222-8333-444455556666`,
      project: `-tmp-p${i}`,
      aiTitle: `session ${i}`,
    });
  }
  const bad = writeRaw(join(s.claude, '-tmp-bad'), `${UUID_C}.jsonl`, '{"cwd":"/tmp/x"}\n');
  chmodSync(bad, 0o000);
  try {
    const { sessions, problems } = await claudeHarness(s.claude).scan();
    // Before the per-file guard, EACCES propagated out of scan() and the
    // allSettled in the registry turned all five good sessions into zero.
    assert.equal(sessions.length, 5, 'the readable sessions must survive');
    assert.ok(problems.some((p) => p.kind === 'unreadable'));
  } finally {
    chmodSync(bad, 0o600);
  }
});

test('multi-byte characters survive the 64KB chunk boundary', async () => {
  const s = makeStore();
  const dir = join(s.claude, '-tmp-utf8');
  // Push a CJK character across the 64KB read boundary. Decoding each chunk
  // independently replaced it with U+FFFD on both sides — and because the
  // mojibake lands inside a valid JSON string, nothing ever reported an error.
  const lines = [
    JSON.stringify({ type: 'assistant', pad: 'x'.repeat(65_500) }),
    JSON.stringify({ type: 'user', cwd: '/tmp/日本', message: { content: 'ok' } }),
  ];
  writeRaw(dir, `${UUID_A}.jsonl`, `${lines.join('\n')}\n`);
  const { sessions } = await claudeHarness(s.claude).scan();
  assert.equal(sessions[0]?.cwd, '/tmp/日本');
  assert.ok(!sessions[0]?.cwd?.includes('�'), 'no replacement characters');
});

test('the tail read grows past its initial window to reach an older title', async () => {
  const s = makeStore();
  const dir = join(s.claude, '-tmp-far');
  // ai-title sits ~100KB from EOF, beyond the 64KB starting window. The old
  // loop only grew when the window held no newline at all, so it returned null
  // here — silently skipping BOTH the title and its last-prompt fallback.
  const lines = [
    JSON.stringify({ type: 'user', cwd: '/tmp/project', message: { content: 'hi' } }),
    JSON.stringify({ type: 'ai-title', aiTitle: 'far back but real', sessionId: UUID_A }),
  ];
  for (let i = 0; i < 300; i++) {
    lines.push(JSON.stringify({ type: 'assistant', pad: 'y'.repeat(350) }));
  }
  writeRaw(dir, `${UUID_A}.jsonl`, `${lines.join('\n')}\n`);

  const h = claudeHarness(s.claude);
  const { sessions } = await h.scan();
  await h.hydrate(sessions, []);
  assert.equal(sessions[0]?.title, 'far back but real');
  assert.equal(sessions[0]?.titleSource, 'ai-title');
});

test('hasUserMessage is resolved during hydration, so the empty filter works', async () => {
  const s = makeStore();
  writeCodexSession(s, { id: UUID_C, userMessage: 'a real question' });
  writeCodexSession(s, { id: '01a010cb-46ce-7e42-ad5f-a8eebdf5acad' }); // no user message
  const h = codexHarness(s.codex);
  const { sessions } = await h.scan();
  await h.hydrate(sessions, []);
  // Filtering before hydration made --include-empty a silent no-op for codex
  // and droid: both hardcoded messageCount: 1 at scan time.
  assert.equal(sessions.length, 2);
  assert.equal(sessions.filter((x) => x.hasUserMessage).length, 1);
});

test('codex branch survives past the first user message', async () => {
  const s = makeStore();
  writeCodexSession(s, { branch: 'codex/signed-bps-target', userMessage: 'do the thing' });
  const h = codexHarness(s.codex);
  const { sessions } = await h.scan();
  await h.hydrate(sessions, []);
  // The scan used to stop at the first user_message, so 33 of 980 real sessions
  // reported a null or stale branch — and branch never matched a query.
  assert.equal(sessions[0]?.branch, 'codex/signed-bps-target');
});

test('short ids stay unique across the whole corpus, not just one harness', () => {
  // A prefix printed by `convo --harness claude` must still resolve when handed
  // to `convo resume`, which searches every harness. These two real ids share
  // four leading characters.
  const claudeId = '0f51c99a-42ce-4902-ae9a-63da40b71644';
  const droidId = '0f5123f4-f9bb-4b94-ac9f-12cbfd6527cf';
  const a = abbreviate([claudeId, droidId]);
  assert.notEqual(a.get(claudeId), a.get(droidId));
  assert.ok(!(a.get(droidId) as string).startsWith(a.get(claudeId) as string));
});

test('terminal control sequences are stripped from displayed strings', () => {
  // \r plus erase-line lets one row overwrite the one above it, hiding the real
  // session; OSC 52 writes the viewer's clipboard.
  const hostile = 'ok\r\x1b[2K\x1b]52;c;cGF5bG9hZA==\x07hidden‮reversed';
  const clean = sanitizeCell(hostile);
  assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(clean));
  assert.ok(clean.includes('hidden'));
});

test('a non-executable file does not masquerade as the harness binary', () => {
  const s = makeStore();
  const fake = writeRaw(join(s.dir, 'fakebin'), 'claude', '#!/bin/sh\n');
  chmodSync(fake, 0o644);
  // isFile() alone accepted this, so a non-executable file earlier on PATH
  // masked the real binary and surfaced as an unexplained EACCES after the
  // pre-spawn banner had already been shown.
  assert.equal(resolveBinary('claude', fake), null);
  chmodSync(fake, 0o755);
  assert.equal(resolveBinary('claude', fake), fake);
});
