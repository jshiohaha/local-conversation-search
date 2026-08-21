import { open } from 'node:fs/promises';

/**
 * Positional reads only. The scan is CPU-bound on Buffer->string decoding
 * (reading 116MB of session bytes costs ~5ms; decoding them costs ~240ms), so
 * every helper here is built to decode as few bytes as possible and to stay in
 * Buffer space while searching.
 *
 * `readline` is deliberately unused: these read 1KB-64KB windows, so streaming
 * buys nothing, and fs.promises is preferred over the sync API purely because
 * sync serialises and measured 55% slower across a corpus.
 */

/** One pathological file must not be able to stall or OOM the whole scan. */
export const MAX_FILE_BYTES = 1024 * 1024;

/**
 * Bytes read, so the byte budget can be asserted in a test. Bytes are the
 * leading indicator for this tool's cost — wall clock is the lagging one, and
 * a byte count does not drift with hardware.
 */
export const counter = { bytes: 0, opens: 0 };
export const resetCounter = (): void => {
  counter.bytes = 0;
  counter.opens = 0;
};

/** Read the first `n` bytes. Returns fewer if the file is shorter. */
export const head = async (file: string, n: number): Promise<Buffer> => {
  const fh = await open(file, 'r');
  counter.opens++;
  try {
    const buf = Buffer.allocUnsafe(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    counter.bytes += bytesRead;
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
};

export type Tail = { buf: Buffer; fromStart: boolean };

/**
 * Read the last `n` bytes, trimmed forward to the first newline so the caller
 * never sees a partial leading record.
 *
 * `fromStart` reports that the window covers the entire file, which is how the
 * caller distinguishes "no match in this file" from "no match in the window".
 */
export const tail = async (file: string, n: number): Promise<Tail> => {
  const fh = await open(file, 'r');
  counter.opens++;
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - n);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, start);
    counter.bytes += bytesRead;
    const win = buf.subarray(0, bytesRead);
    if (start === 0) return { buf: win, fromStart: true };
    // Drop the partial first line, or JSON.parse fails and the catch swallows it.
    const nl = win.indexOf(0x0a);
    return nl === -1 ? { buf: win.subarray(0, 0), fromStart: false } : { buf: win.subarray(nl + 1), fromStart: false };
  } finally {
    await fh.close();
  }
};

/**
 * Find the LAST line containing `needle` by searching raw bytes, then decode
 * only that one line.
 *
 * Growth loop guards against giant records: the corpus contains a single
 * 1.1MB line and 67 lines over 64KB. If a file ends inside one, a fixed window
 * holds no complete line boundary and would silently return null — which is
 * indistinguishable from "this session has no title" and falls through to a
 * worse fallback with no error.
 */
export const lastLineContaining = async (
  file: string,
  needle: string,
  startWindow = 64 * 1024,
): Promise<string | null> => {
  const pat = Buffer.from(needle);
  for (let win = startWindow; win <= MAX_FILE_BYTES; win *= 2) {
    const { buf, fromStart } = await tail(file, win);
    const hit = buf.lastIndexOf(pat);
    if (hit !== -1) {
      const from = buf.lastIndexOf(0x0a, hit) + 1;
      let to = buf.indexOf(0x0a, hit);
      if (to === -1) to = buf.length;
      return buf.toString('utf8', from, to);
    }
    // Covered the whole file, or the window holds at least one full line and
    // still has no match: the answer really is "not present".
    if (fromStart || buf.indexOf(0x0a) !== -1) return null;
  }
  return null;
};

/**
 * Stream lines until `stop` returns a value, reading at most `maxBytes`.
 * Used only during hydration, so it runs over ~30 files rather than ~1,200.
 */
export const scanLines = async <T>(
  file: string,
  stop: (line: string) => T | undefined,
  maxBytes = MAX_FILE_BYTES,
): Promise<T | undefined> => {
  const fh = await open(file, 'r');
  counter.opens++;
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let carry = '';
    let pos = 0;
    while (pos < maxBytes) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
      if (bytesRead === 0) break;
      counter.bytes += bytesRead;
      pos += bytesRead;
      const text = carry + chunk.toString('utf8', 0, bytesRead);
      const lines = text.split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) {
        if (!line) continue;
        const got = stop(line);
        if (got !== undefined) return got;
      }
    }
    // A live harness may be mid-append; the trailing partial line is normal.
    if (carry) return stop(carry);
    return undefined;
  } finally {
    await fh.close();
  }
};

/** JSON.parse that never throws. Malformed lines are routine, not exceptional. */
export const tryParse = (line: string): Record<string, unknown> | null => {
  try {
    const v: unknown = JSON.parse(line);
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};
