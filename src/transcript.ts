import { scanLines, tryParse } from './jsonl.ts';
import type { HarnessName, Session } from './types.ts';

/**
 * Normalised conversation turn, shared across all three harnesses.
 *
 * The three on-disk formats agree on almost nothing below the header line, so
 * this is where their differences stop. Everything downstream — markdown
 * rendering, secret scanning, sync — works only against this shape.
 */
export type Turn = {
  seq: number;
  role: 'user' | 'assistant';
  at: string | null;
  /** Prose the human or the model wrote. Empty for a pure tool turn. */
  text: string;
  /** Model reasoning, where the harness records it separately. */
  thinking?: string;
  tools: ToolCall[];
};

export type ToolCall = {
  name: string;
  input?: string;
  output?: string;
  /** True when input or output was cut to the per-call byte cap. */
  truncated?: boolean;
};

/** Per tool call, per direction. Tool results routinely run to megabytes. */
export const DEFAULT_TOOL_CAP = 4000;

const cap = (s: string, n: number): { text: string; truncated: boolean } =>
  s.length <= n ? { text: s, truncated: false } : { text: s.slice(0, n), truncated: true };

const asText = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  return JSON.stringify(v);
};

/**
 * Injected context, not something a person wrote. Kept out of the transcript
 * so an exported conversation reads like the conversation actually did.
 */
const isInjected = (s: string): boolean =>
  s.startsWith('<system-reminder>') ||
  s.startsWith('<permissions instructions>') ||
  s.startsWith('<local-command-stdout>');

export const readTurns = async (
  session: Session,
  opts: { tools: boolean; toolCap?: number } = { tools: true },
): Promise<Turn[]> => {
  const limit = opts.toolCap ?? DEFAULT_TOOL_CAP;
  const turns: Turn[] = [];
  const push = (t: Omit<Turn, 'seq'>): void => {
    if (!t.text && !t.thinking && t.tools.length === 0) return;
    turns.push({ ...t, seq: turns.length });
  };

  const readers: Record<HarnessName, () => Promise<void>> = {
    claude: () => anthropicShaped(session.file, push, opts.tools, limit, 'claude'),
    droid: () => anthropicShaped(session.file, push, opts.tools, limit, 'droid'),
    codex: () => codexShaped(session.file, push, opts.tools, limit),
  };
  await readers[session.harness]();
  return turns;
};

/**
 * Claude Code and Droid both store Anthropic-shaped messages: a `role` plus a
 * content array of text / thinking / tool_use / tool_result parts. Droid wraps
 * each one in a `{type:"message", message:{…}}` envelope; Claude puts the
 * fields on the record itself.
 */
const anthropicShaped = async (
  file: string,
  push: (t: Omit<Turn, 'seq'>) => void,
  wantTools: boolean,
  limit: number,
  harness: 'claude' | 'droid',
): Promise<void> => {
  // Tool results arrive on the FOLLOWING user record, keyed by tool_use_id, so
  // outputs are stitched back onto the call that produced them.
  const pending = new Map<string, ToolCall>();

  await scanLines<never>(file, (line) => {
    const rec = tryParse(line);
    if (!rec) return undefined;

    const isMsg = harness === 'droid' ? rec.type === 'message' : rec.type === 'user' || rec.type === 'assistant';
    if (!isMsg) return undefined;
    if (rec.isSidechain === true) return undefined; // subagent chatter

    const msg = rec.message as { role?: unknown; content?: unknown } | undefined;
    const role = (typeof msg?.role === 'string' ? msg.role : rec.type) === 'assistant' ? 'assistant' : 'user';
    const at = typeof rec.timestamp === 'string' ? rec.timestamp : null;
    const content = msg?.content;

    let text = '';
    let thinking = '';
    const tools: ToolCall[] = [];

    if (typeof content === 'string') {
      if (!isInjected(content)) text = content;
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        switch (p.type) {
          case 'text': {
            const t = asText(p.text);
            if (t && !isInjected(t)) text += (text ? '\n\n' : '') + t;
            break;
          }
          case 'thinking': {
            const t = asText(p.thinking ?? p.text);
            if (t) thinking += (thinking ? '\n\n' : '') + t;
            break;
          }
          case 'tool_use': {
            if (!wantTools) break;
            const inp = cap(asText(p.input), limit);
            const call: ToolCall = {
              name: asText(p.name) || 'tool',
              input: inp.text,
              truncated: inp.truncated,
            };
            tools.push(call);
            if (typeof p.id === 'string') pending.set(p.id, call);
            break;
          }
          case 'tool_result': {
            if (!wantTools) break;
            const out = cap(asText(p.content), limit);
            const call = typeof p.tool_use_id === 'string' ? pending.get(p.tool_use_id) : undefined;
            if (call) {
              call.output = out.text;
              call.truncated = call.truncated || out.truncated;
              pending.delete(p.tool_use_id as string);
            }
            break;
          }
          default:
            break; // images and anything a future version adds
        }
      }
    }

    push({ role, at, text, ...(thinking ? { thinking } : {}), tools });
    return undefined;
  });
};

/**
 * Codex splits one conversation across two record families: `event_msg`
 * carries the human-visible turns, `response_item` carries tool traffic. Tool
 * calls and their outputs are separate records matched on `call_id`.
 */
const codexShaped = async (
  file: string,
  push: (t: Omit<Turn, 'seq'>) => void,
  wantTools: boolean,
  limit: number,
): Promise<void> => {
  const pending = new Map<string, ToolCall>();
  let open: { role: 'user' | 'assistant'; at: string | null; text: string; thinking: string; tools: ToolCall[] } | null =
    null;

  const flush = (): void => {
    if (!open) return;
    push({ role: open.role, at: open.at, text: open.text, ...(open.thinking ? { thinking: open.thinking } : {}), tools: open.tools });
    open = null;
  };

  await scanLines<never>(file, (line) => {
    const rec = tryParse(line);
    if (!rec) return undefined;
    const pay = rec.payload as Record<string, unknown> | undefined;
    if (!pay) return undefined;
    const at = typeof rec.timestamp === 'string' ? rec.timestamp : null;

    if (rec.type === 'event_msg') {
      switch (pay.type) {
        case 'user_message': {
          const t = asText(pay.message);
          if (!t || isInjected(t)) break;
          flush();
          open = { role: 'user', at, text: t, thinking: '', tools: [] };
          flush();
          break;
        }
        case 'agent_message': {
          const t = asText(pay.message);
          if (!t) break;
          if (open?.role === 'assistant') open.text += (open.text ? '\n\n' : '') + t;
          else {
            flush();
            open = { role: 'assistant', at, text: t, thinking: '', tools: [] };
          }
          break;
        }
        case 'agent_reasoning': {
          const t = asText(pay.text ?? pay.message);
          if (!t) break;
          if (open?.role !== 'assistant') {
            flush();
            open = { role: 'assistant', at, text: '', thinking: '', tools: [] };
          }
          // Codex re-emits reasoning incrementally, so the same chunk arrives
          // more than once. Keep only what is actually new.
          if (open && !open.thinking.includes(t)) {
            open.thinking += (open.thinking ? '\n\n' : '') + t;
          }
          break;
        }
        default:
          break;
      }
      return undefined;
    }

    if (rec.type === 'response_item' && wantTools) {
      const id = typeof pay.call_id === 'string' ? pay.call_id : undefined;
      if (pay.type === 'custom_tool_call' || pay.type === 'function_call') {
        const inp = cap(asText(pay.input ?? pay.arguments), limit);
        const call: ToolCall = { name: asText(pay.name) || 'tool', input: inp.text, truncated: inp.truncated };
        if (open?.role !== 'assistant') {
          flush();
          open = { role: 'assistant', at, text: '', thinking: '', tools: [] };
        }
        open?.tools.push(call);
        if (id) pending.set(id, call);
      } else if (pay.type === 'custom_tool_call_output' || pay.type === 'function_call_output') {
        const out = cap(asText(pay.output), limit);
        const call = id ? pending.get(id) : undefined;
        if (call) {
          call.output = out.text;
          call.truncated = call.truncated || out.truncated;
          if (id) pending.delete(id);
        }
      }
    }
    return undefined;
  });

  flush();
};
