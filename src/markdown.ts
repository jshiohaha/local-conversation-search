import { homedir } from 'node:os';
import { shortenPath } from './text.ts';
import type { Session } from './types.ts';
import type { Turn } from './transcript.ts';

/**
 * Secret shapes worth flagging before a conversation lands in a git repo.
 *
 * Measured on the real corpus: 3 Claude sessions carry one of these in prose,
 * 28 more only inside tool output. Tool output is exported, so the warning
 * matters more than the count suggests.
 */
const SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['credential assignment', /(?:api[_-]?key|secret|password|token|mnemonic|private[_-]?key)\s*[=:]\s*["']?[A-Za-z0-9/+_-]{16,}/gi],
  ['openai-style key', /\bsk-[A-Za-z0-9]{16,}/g],
  ['github token', /\bgh[pousr]_[A-Za-z0-9]{20,}/g],
  ['aws access key', /\bAKIA[0-9A-Z]{12,}/g],
  ['keypair byte array', /\[\s*(?:\d{1,3}\s*,\s*){31,}\d{1,3}\s*\]/g],
  ['bearer token', /\bBearer\s+[A-Za-z0-9._-]{20,}/g],
  ['private key block', /-----BEGIN[ A-Z]*PRIVATE KEY-----/g],
];

/** Best-effort, never a guarantee. Reports what matched; redacts nothing. */
export const scanSecrets = (text: string): string[] => {
  const hits: string[] = [];
  for (const [name, rx] of SECRET_PATTERNS) {
    rx.lastIndex = 0;
    if (rx.test(text)) hits.push(name);
  }
  return hits;
};

const yamlString = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** Fence long enough to survive whatever backticks the content already has. */
const fenceFor = (body: string): string => {
  let longest = 0;
  for (const m of body.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return '`'.repeat(Math.max(3, longest + 1));
};

const block = (body: string, lang = ''): string => {
  const f = fenceFor(body);
  return `${f}${lang}\n${body}\n${f}`;
};

export const renderMarkdown = (
  session: Session,
  turns: readonly Turn[],
  shortId: string,
): string => {
  const home = homedir();
  const date = new Date(session.updatedAt).toISOString().slice(0, 10);
  const out: string[] = [];

  out.push('---');
  out.push(`harness: ${session.harness}`);
  out.push(`id: ${session.id}`);
  out.push(`cwd: ${session.cwd ? yamlString(session.cwd) : 'null'}`);
  if (session.branch) out.push(`branch: ${yamlString(session.branch)}`);
  out.push(`updated: ${new Date(session.updatedAt).toISOString()}`);
  out.push(`turns: ${turns.length}`);
  if (session.titleSource) out.push(`title_source: ${session.titleSource}`);
  out.push(`resume: ${yamlString(`convo resume ${shortId}`)}`);
  out.push('---');
  out.push('');
  out.push(`# ${session.title ?? '(untitled)'}`);
  out.push('');
  out.push(
    `\`${session.harness}\` · ${date} · ${session.cwd ? shortenPath(session.cwd, home) : '(unknown directory)'}` +
      (session.branch ? ` · \`${session.branch}\`` : ''),
  );
  out.push('');

  for (const t of turns) {
    out.push(`## ${t.role}`);
    out.push('');
    if (t.thinking) {
      out.push('<details><summary>reasoning</summary>');
      out.push('');
      out.push(t.thinking);
      out.push('');
      out.push('</details>');
      out.push('');
    }
    if (t.text) {
      out.push(t.text);
      out.push('');
    }
    for (const call of t.tools) {
      const label = `${call.name}${call.truncated ? ' — truncated' : ''}`;
      out.push(`<details><summary>🔧 ${label}</summary>`);
      out.push('');
      if (call.input) {
        out.push('**input**');
        out.push('');
        out.push(block(call.input, 'json'));
        out.push('');
      }
      if (call.output) {
        out.push('**output**');
        out.push('');
        out.push(block(call.output));
        out.push('');
      }
      out.push('</details>');
      out.push('');
    }
  }

  return `${out.join('\n').replace(/\n{3,}$/, '\n')}\n`;
};

/** Filesystem-safe slug for a path segment. */
export const slug = (s: string, max = 60): string => {
  const base = s
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return (base || 'untitled').slice(0, max).replace(/-+$/, '');
};
