import { open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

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

/**
 * One pathological file must not stall or OOM the scan. Set above the largest
 * single line observed in a real store (1.1MB) so the growth loop in
 * lastLineContaining can actually clear it.
 */
const MAX_FILE_BYTES = 4 * 1024 * 1024;

/**
 * Bytes read, so the byte budget can be asserted in a test. Bytes are the
 * leading indicator for this tool's cost — wall clock is the lagging one, and
 * a byte count does not drift with hardware.
 */
export const counter = { bytes: 0 };
export const resetCounter = (): void => {
  counter.bytes = 0;
};

/** Read the first `n` bytes. Returns fewer if the file is shorter. */
export const head = async (file: string, n: number): Promise<Buffer> => {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    counter.bytes += bytesRead;
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
};

type Window = { buf: Buffer; start: number; size: number };

/**
 * Read the last `n` bytes, trimmed forward to the first newline so the caller
 * never sees a partial leading record.
 *
 * Safe to decode: both ends of the slice land on a newline, which is ASCII, so
 * no multi-byte sequence is ever cut. (scanLines cannot assume this — see the
 * StringDecoder there.)
 */
const tail = async (file: string, n: number): Promise<Window> => {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - n);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, start);
    counter.bytes += bytesRead;
    const win = buf.subarray(0, bytesRead);
    if (start === 0) return { buf: win, start, size };
    // Drop the partial first line, or JSON.parse fails and the catch swallows it.
    const nl = win.indexOf(0x0a);
    return nl === -1
      ? { buf: win.subarray(0, 0), start, size }
      : { buf: win.subarray(nl + 1), start, size };
  } finally {
    await fh.close();
  }
};

/**
 * Find the LAST line containing `needle` by searching raw bytes, then decode
 * only that one line.
 *
 * The window grows until it either finds the needle or covers the whole file.
 * Growing on "no match yet" rather than only on "no newline yet" is what makes
 * this correct: a title further back than the initial window would otherwise be
 * reported as absent, silently, and so would its fallback.
 */
export const lastLineContaining = async (
  file: string,
  needle: string,
  startWindow = 64 * 1024,
): Promise<string | null> => {
  const pat = Buffer.from(needle);
  for (let win = startWindow; ; win *= 2) {
    const { buf, start, size } = await tail(file, win);
    const hit = buf.lastIndexOf(pat);
    if (hit !== -1) {
      const from = buf.lastIndexOf(0x0a, hit) + 1;
      let to = buf.indexOf(0x0a, hit);
      if (to === -1) to = buf.length;
      return buf.toString('utf8', from, to);
    }
    // Covered the whole file, or refusing to read further: really not present.
    if (start === 0 || win >= size || win >= MAX_FILE_BYTES) return null;
  }
};

/**
 * Stream lines until `stop` returns a value, reading at most `maxBytes`.
 * Used during hydration and the structural cwd probe.
 */
export const scanLines = async <T>(
  file: string,
  stop: (line: string) => T | undefined,
  maxBytes = MAX_FILE_BYTES,
): Promise<T | undefined> => {
  const fh = await open(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    // Chunks cut at arbitrary byte offsets, so a multi-byte character can
    // straddle the boundary. Decoding each chunk independently turns it into
    // replacement characters on both sides — permanently, and silently, since
    // the mojibake sits inside a valid JSON string and still parses.
    const decoder = new StringDecoder('utf8');
    let carry = '';
    let pos = 0;
    while (pos < maxBytes) {
      const want = Math.min(chunk.length, maxBytes - pos);
      const { bytesRead } = await fh.read(chunk, 0, want, pos);
      if (bytesRead === 0) break;
      counter.bytes += bytesRead;
      pos += bytesRead;
      const text = carry + decoder.write(chunk.subarray(0, bytesRead));
      const lines = text.split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) {
        if (!line) continue;
        const got = stop(line);
        if (got !== undefined) return got;
      }
    }
    // A live harness may be mid-append; a trailing partial line is normal.
    carry += decoder.end();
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
