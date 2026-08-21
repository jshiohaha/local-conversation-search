/**
 * Everything here exists because titles and paths are untrusted: they are
 * model-generated or user-pasted, and they reach a terminal and an argv.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Session ids reach argv. `claude --resume` takes an *optional* value, so an id
 * of `--dangerously-skip-permissions` is not consumed as that flag's value — it
 * becomes a separate argument. spawn() without a shell prevents shell
 * injection, not argument injection. Every real id in the corpus is a UUID, so
 * this rejects nothing legitimate.
 */
export const isValidId = (id: string): boolean => UUID.test(id);

/**
 * C0/C1 controls, DEL, and bidi overrides.
 *
 * 26% of Claude session files contain raw ESC bytes, and the title fallback
 * chain reads message text directly. \r lets one row overwrite another and hide
 * it; \x1b[2K rewrites a line so the display differs from what resume will
 * actually use; OSC 52 writes the viewer's clipboard.
 */
const UNSAFE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

export const sanitizeCell = (s: string): string =>
  s.replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();

/** Width-aware enough for CJK and emoji, which otherwise skew every column. */
export const displayWidth = (s: string): number => {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff);
    w += wide ? 2 : 1;
  }
  return w;
};

export const truncate = (s: string, width: number): string => {
  if (displayWidth(s) <= width) return s;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = displayWidth(ch);
    if (w + cw > width - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
};

export const pad = (s: string, width: number): string => {
  const t = truncate(s, width);
  return t + ' '.repeat(Math.max(0, width - displayWidth(t)));
};

/**
 * Shortest unique prefix per id, git-style, computed over the merged result set.
 *
 * A fixed width does not work. Codex ids are UUIDv7, so the leading hex is a
 * millisecond timestamp: across 961 codex sessions, 8-char prefixes yield only
 * 823 distinct values, with 50 sessions sharing one. Claude's UUIDv4 is unique
 * at 4 chars. This gives each harness the length it actually needs.
 */
export const abbreviate = (ids: readonly string[], floor = 4): Map<string, string> => {
  // Sort once: an id can only share a prefix with its neighbours in sorted
  // order, so each needs comparing against two others rather than all n. The
  // previous pairwise loop ran ~3M string allocations per listing at 1,200
  // sessions, on every invocation.
  const flat = ids.map((id) => [id, id.replace(/-/g, '')] as const);
  const sorted = [...flat].sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));

  const common = (a: string, b: string): number => {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return i;
  };

  const out = new Map<string, string>();
  for (let i = 0; i < sorted.length; i++) {
    const [id, me] = sorted[i] as readonly [string, string];
    const prev = i > 0 ? (sorted[i - 1] as readonly [string, string])[1] : '';
    const next = i + 1 < sorted.length ? (sorted[i + 1] as readonly [string, string])[1] : '';
    // One char past the longest shared prefix with either neighbour.
    const need = Math.max(common(me, prev), common(me, next)) + 1;
    out.set(id, me.slice(0, Math.min(Math.max(floor, need), me.length)));
  }
  return out;
};

export const humanAge = (ms: number, now = Date.now()): string => {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  const d = Math.round(h / 24);
  if (d < 60) return `${d}d`;
  return `${Math.round(d / 30)}mo`;
};

/** Shorten an absolute path for display: strip $HOME and a leading projects/. */
export const shortenPath = (p: string, home: string): string => {
  const s = p.startsWith(home) ? p.slice(home.length).replace(/^\//, '') : p;
  return s.replace(/^projects\//, '');
};
