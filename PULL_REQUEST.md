# feat: `convo` — one command to list and resume conversations across every harness

## Summary

Sessions are stored per-harness and keyed by working directory, so resuming one means
already knowing which harness it was *and* which directory you were in. `convo` joins both
axes: one command, every conversation, from anywhere.

```
$ convo timelock -n 3
HARNESS  ID    WHEN   PROJECT                             TITLE
claude   9c20  8d     solana/orca/loopscale-program-lib…  ⚠ Fix timelock account decoding byte mi…

$ convo resume 9c20
→ /Users/you/.local/bin/claude --resume 9c207abc-10a2-4d34-bff2-8911717c033b
  in /Users/you/projects/solana/orca/loopscale-program-library/rust-sdk/client
```

Covers **Claude Code** (176 sessions), **Codex** (980), and **Droid** (42) — 1,198
conversations across 645 MB. Zero runtime dependencies, no build step, Node ≥22.18 via type
stripping.

## Key decisions

**No index.** Measured before deciding: reading every byte of the store costs ~5 ms, but
*decoding* those bytes into JS strings costs ~240 ms. The scan is CPU-bound, not I/O-bound,
so the design decodes as little as possible rather than caching. A two-phase scan —
structural pass over everything, title hydration only for displayed rows — reads 25 MB of
645 MB and finishes in ~120 ms. An index would have to beat that *including* its own
staleness check across 1,198 `stat` calls.

**cwd is always read from inside the file.** The munged directory name is lossy:
`/a/foo/bar` and `/a/foo-bar` both become `-a-foo-bar`. Verified the forward mapping holds
for all 52 Claude directories — which confirms the scheme without making it invertible.

**Short ids are shortest-unique-prefix over the whole corpus.** Codex uses UUIDv7, so the
leading hex is a millisecond timestamp: 8-char prefixes give only 823 distinct values across
961 sessions, with 50 sharing one. Claude's UUIDv4 is unique at 4. The ID column is
deliberately ragged.

**Everything parsed is untrusted.** Session files mix model output, ingested web/repo
content, and pasted text — all prompt-injection channels — and `convo` turns strings from
them into a process launch. Ids are UUID-validated before reaching `argv` (`claude --resume`
takes an *optional* value, so `--dangerously-skip-permissions` would arrive as its own
flag). Working directories are `realpath`-resolved before both the check and the launch.
Control characters are stripped from every output path — 26% of real Claude files contain
raw `ESC` bytes.

## Testing

35 fixture-based tests; `npm test` and `npm run typecheck` clean.

Adversarial fixtures cover a truncated final line (a live harness appending while you read),
a 200 KB single line, non-UTF8 bytes, symlinks, subagent transcripts, an unreadable file
among good ones, multi-byte characters straddling a 64 KB read boundary, and a harness whose
root vanishes mid-scan. Byte budgets are asserted directly — a byte count is the right
invariant here and doesn't drift with hardware.

One test hashes and `stat`s a whole fixture store before and after a scan to keep
"read-only" true rather than aspirational.

## Review found nine real defects

Six reviewers ran against the plan and four against the implementation. Fixes in `91cdbf3`:

| Defect | Consequence |
| --- | --- |
| `pmap` had no per-item guard | One unreadable file returned **zero** sessions for that harness |
| `scanLines` decoded each 64 KB chunk independently | Silent UTF-8 corruption at every boundary, inside valid JSON |
| Tail read only grew when the window held no newline | A title >64 KB back was reported absent — along with its fallback |
| Empty filter ran before hydration | `--include-empty` was a no-op; 84 empty sessions always shown |
| Query searched a 600-row slab | `convo axum` found nothing; `convo axum -n 2000` found three |
| Codex branch scan stopped at the first user message | 33 null/stale branches; branch never matched a query at all |
| Ids abbreviated over the filtered set | An id shown under `--harness` could fail to resume |
| `resume` never sanitized its output | OSC 52 clipboard write reproduced from a session title |
| `resolveBinary` checked `isFile()` only | A non-executable file on `PATH` masked the real binary |

The three that produced *wrong answers* rather than crashes — the empty filter, the query
slab, and the branch scan — were each found by more than one reviewer independently.

## Demo

`demo/convo.cast` (asciicast v2, 21 s) and `demo/convo-session.txt`. Output is captured
verbatim from the live store; only keystroke timing is synthesized.

## Not included

Full-text `search` and `convo show` are deferred: both need a redaction pass first, since
pattern-scanning the corpus found 178 files with secret-shaped assignments and 37 containing
Solana keypair byte arrays. OpenCode and Amp adapters are sketched in the plan. Cursor,
Windsurf, and Antigravity resume through a GUI rather than a directory, so they don't fit
the problem this solves.

---

Plan and full research: `docs/plans/2026-08-21-feat-cross-harness-conversation-aggregator-plan.md`
