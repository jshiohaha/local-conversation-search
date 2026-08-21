---
title: "feat: `convo` — one command to list and resume conversations across every harness and directory"
type: feat
date: 2026-08-21
status: planned
revision: 2 (deepened)
---

# ✨ `convo` — cross-harness, cross-directory conversation index

## Enhancement Summary

**Deepened on:** 2026-08-21
**Reviewers run:** simplicity, agent-native, architecture, TypeScript, security, performance
**Net effect:** surface cut roughly in half; seven defects fixed that would each have shipped; the scan restructured into two phases for a measured **25× speedup** (0.40 s → 0.06 s at 1×; 1.93 s → 0.19 s at 5×).

### What changed and why

1. **Scope cut to two commands plus `doctor`.** `show`, `projects`, `--fork`, `--since`, `--branch`, and the `--print` flag are out of v1. They don't trace to the stated pain, and `show` alone is three transcript renderers — more work than Phases 1 and 2 combined.
2. **The ID scheme was broken.** Codex uses UUIDv7, so 8-char prefixes are near-worthless: **823 distinct prefixes across 961 sessions, with 50 sessions sharing one.** Replaced with git-style shortest-unique-prefix computed over the merged result set.
3. **The Claude glob was wrong.** Subagent transcripts live at `<munged>/<uuid>/subagents/agent-*.jsonl`. A recursive walk yields 230 files, 54 of them non-resumable. A depth-1 glob yields exactly **176** real sessions.
4. **~30% of sessions point at directories that no longer exist** (11/39 Claude cwds, 33/90 Codex). `resume` would have `ENOENT`-crashed on a third of the corpus. Now pre-flighted and marked in `list`.
5. **Untrusted-input handling added.** 26% of Claude files contain raw ESC bytes; 4 Codex cwds contain spaces. Titles and paths are model-generated or user-pasted and reach both a terminal and an `argv`.
6. **Node engine floor was wrong** — type stripping is flag-gated below 22.18, so `>=22.6` produces a binary that simply fails.
7. **The original design missed its own performance bar.** Benchmarked at **1.93 s p50 at 5× scale** against a `< 1.5 s` criterion. The bottleneck was misdiagnosed: reading all bytes costs 5 ms, decoding them costs 240 ms — the scan is CPU-bound on `Buffer.toString`, not I/O-bound. Restructured into a structural pass over everything plus title hydration for only the ~30 displayed rows.

### Conflicts adjudicated

The simplicity and agent-native reviewers disagreed head-on. Scope decisions follow the two choices already made for this project — *list by default, `resume` to launch* and *metadata now, full-text later* — so simplicity's cuts win and `search` stays in Phase 4. Agent-native's **correctness** findings (non-TTY hang, stdout/stderr discipline, EPIPE) are taken in full; its calls for an MCP server, a normalized `show`, and promoting `search` are declined.

The architecture reviewer's `SessionSource` / `SessionQuery` / `discover`+`read` query-pushdown layer and declarative probe chains are **declined** as speculative at three adapters. Its bug fixes are taken.

---

## Overview

A zero-dependency Node CLI that scans the on-disk session stores of every coding harness
on this machine, presents them as one time-ordered list regardless of which directory they
happened in, and relaunches the right harness in the right working directory on demand.

```
$ convo -n 5
HARNESS  ID      WHEN   PROJECT                          TITLE
claude   9c20    2h     orca/loopscale-program-library   Fix timelock account decoding byte mismatch
codex    019f54e6a1  5h orca/kelpfarm                    Compare block oracle setup with senders
droid    fab0    1d     privacy-hackathon-2026/invoice   Mock telegram gates for local testing
claude   3f1e    2d     nanoclaw                         Add exponential backoff to webhook retries
codex    019a5575f2  3d orca/whirlpools-staging       ⚠ Reposition instruction safety review

⚠ = working directory no longer exists

$ convo resume 9c20
→ /Users/jacobshiohira/.local/bin/claude --resume 9c207abc-10a2-4d34-bff2-8911717c033b
  in /Users/jacobshiohira/projects/solana/orca/loopscale-program-library/rust-sdk/client
```

Note the ID column is ragged: Claude's UUIDv4 abbreviates to 4 chars, Codex's UUIDv7 needs
10+. That is honest output, not a formatting bug — see Gotcha #5.

## Problem Statement

Sessions are stored **per-harness and keyed by working directory**. To resume one you must
already know which harness it was and which directory you were in. No view crosses either axis.

Measured on this machine (2026-08-21):

| Harness | Store | Sessions | On disk | Distinct cwds |
|---|---|---:|---:|---:|
| Claude Code | `~/.claude/projects/<munged-cwd>/<uuid>.jsonl` | **176** | 116 MB | 39 |
| Codex | `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl` | 961 | 529 MB | 90 |
| Droid (Factory) | `~/.factory/sessions/<munged-cwd>/<uuid>.jsonl` | 42 | — | 14 |
| **v1 total** | | **1,179** | **645 MB** | **143** |

(The 54 subagent transcripts account for a further 21.6 MB and are excluded — see Gotcha #8.)

Of those, **77 Codex sessions have no user message at all** (abandoned) and 5 Claude
sessions have ≤1 message. Hidden by default behind `--include-empty`, leaving ~1,096
conversations that are actually worth resuming.

What each harness offers today, and where it stops:

- `claude --resume` — interactive picker, **only for the current cwd**. Wrong directory, empty list.
- `codex resume --all` — cross-directory picker (its `--help` confirms the flag "disables cwd filtering"). Codex only.
- `droid --resume` / `droid search <query>` — cross-session search. Droid only.

The capability exists in fragments; nothing joins them. The daily failure is *"I fixed this
two days ago — was that Claude or Codex, and was it `kelpfarm` or `whirlpools-staging`?"*

## Proposed Solution

One binary, `convo`:

```
convo [query]              list, newest first; query substring-matches title + cwd + branch
  --harness <name>         claude | codex | droid; repeatable, OR'd
  -n <N>                   default 30; must be a positive integer
  --include-empty          show sessions with no user message
  --json                   machine-readable envelope
convo resume <id-prefix>   echo the resolved command, then spawn it in the right cwd
  --yes                    skip the guard on an unusual cwd
convo doctor               stores, binaries, counts, and every session that failed to parse
```

Three commands, four flags. A single positional query replaces `--project` and `--branch`
because in the failure mode above you remember *what you were doing*, not the branch name.

### Why no index in v1

**The scan is CPU-bound in Node, and the cost is proportional to bytes decoded into JS
strings — not to bytes on disk.** That framing, not "disk is fast," is what keeps this
decision correct as the corpus grows. Measured on the 176-file / 116 MB Claude corpus
(M4 Pro, Node 22.22, concurrency 16):

| step | 1× | 5× |
|---|---:|---:|
| `fsp.readFile` bytes only, no parsing | **5 ms** | 20 ms |
| + `Buffer.indexOf` scan, staying in bytes | 53 ms | 218 ms |
| + per-line `buf.toString('utf8')` | **240 ms** | 951 ms |
| tail-64 KB `Buffer.lastIndexOf` + one `JSON.parse` | **8 ms** | 24 ms |

Reading every byte costs 5 ms. Decoding those bytes costs 240 ms. **Buffer→string decoding
is 78% of the runtime**, and it does not go away on a faster disk. Cold cache adds only
5–25%. So the design's only real job is to decode as little as possible — the two-phase
scan below decodes ~6 MB of a 645 MB corpus.

That yields **60 ms at 1× and 190 ms at 5×, cold**, which extrapolates to roughly 20×
current scale before reaching 1 s. An index would have to beat 60 ms *including* its own
staleness check across 1,179 `stat` calls (6 ms) — it cannot win enough to justify the
invalidation logic. Phase 4 adds one only when full-text search needs it, behind the same
command surface.

**Rejected:** a `SessionSource`/`SessionQuery` abstraction to "allow an index later." At
three adapters that is speculative generality, and the earlier draft cited the interface
three times as load-bearing while never defining it. The honest mitigation for "this got
too big" is that it is ~500 lines and can be rewritten.

### The two-phase scan

`convo` prints 30 rows. Only those 30 need a title — which is the expensive field in every
harness. So split the work:

- **Phase A — structural, over every file.** `readdir` + `stat` + one small positional read → `{harness, id, cwd, updatedAt}`.
- **Phase B — filter, sort by `updatedAt`, `slice(0, N)`.** Pure, no I/O.
- **Phase C — hydrate, over the N surviving rows only.** Resolve `title` and `branch`.

Measured phase breakdown at 5×: walk 25 ms, structural 129 ms, sort 0.8 ms, **hydrate 30
rows 0–1 ms**. Titles cost essentially nothing once you only fetch thirty of them.

This is not extra machinery — it makes the Codex adapter *simpler*, because the expensive
"stream to the first user message" path now runs for 30 files instead of 961.

Concurrency is bounded at **16** via a small `pmap`; the curve is flat from 8 to 64, so
higher buys nothing. A raw `Promise.all(files.map(readFile))` is forbidden: it completes,
but materializes the whole corpus at **3.5 GB RSS** on a 5× store. (EMFILE is a non-issue —
Node raises `RLIMIT_NOFILE` at startup; memory is the actual hazard.)

## Technical Approach

### Module layout

```
bin/convo.mjs              entry; suppresses type-stripping ExperimentalWarning; top-level catch
src/cli.ts                 parseArgs dispatch + USAGE
src/types.ts               Session, ScanResult, Problem, SpawnSpec, HarnessName
src/roots.ts               default store roots + env overrides; the ONLY module that reads $HOME
src/jsonl.ts               readLines(file, { maxBytes }) — the only file-reading primitive
src/text.ts                sanitizeCell, truncate, abbreviate, pad, padLeft
src/harness/claude.ts      store glob + parse + launch spec
src/harness/codex.ts
src/harness/droid.ts
src/harness/index.ts       registry; the only place that enumerates harnesses
src/commands/{list,resume,doctor}.ts
test/convo.test.ts         fixtures, incl. the adversarial corpus
tsconfig.json
```

Commands parse argv, call the registry, and format. **No `fs` and no `spawn` in
`src/commands/*`** — that rule is what keeps the parsers pure and testable.

### The core record

```ts
// src/types.ts — type aliases only. No enums, namespaces, or parameter properties:
// `erasableSyntaxOnly` makes those a compile error, and they cannot survive type stripping.
export type HarnessName = 'claude' | 'codex' | 'droid';

export type Session = {
  harness: HarnessName;
  id: string;              // validated UUID. Never a filename stem taken on trust.
  cwd: string | null;      // absolute, read from inside the file. null = unresolvable.
  cwdExists: boolean;      // pre-flighted; ~30% of the corpus is false
  title: string | null;    // null only when no text exists anywhere
  titleSource: 'ai-title' | 'session-title' | 'last-prompt' | 'first-user-message' | null;
  branch: string | null;
  updatedAt: number;       // file mtime
  messageCount: number;    // 0 = abandoned, hidden unless --include-empty
  file: string;
  producerVersion: string | null;  // codex cli_version; null elsewhere
};

export type Problem = {
  harness: HarnessName;
  file: string;
  kind: 'bad-id' | 'no-cwd' | 'unparseable' | 'empty' | 'symlink' | 'oversized';
  detail: string;
};

// Two channels, because `doctor` cannot report failures that `scan()` never returns.
export type ScanResult = { sessions: Session[]; problems: Problem[] };

export type Harness = {
  name: HarnessName;
  detect(): { storeRoot: string; storePresent: boolean; binary: string | null };
  scan(): ScanResult;
  spawnSpec(target: { id: string; cwd: string }): SpawnSpec;
};

export type SpawnSpec = { bin: string; args: string[]; cwd: string };
```

Two fixes encoded here. **`detect()` splits store presence from binary presence** — a
populated `~/.claude/projects` with no `claude` on PATH (nvm switch, reinstall) must still
list all 176 sessions; only `resume` fails. Hiding a third of someone's history because a
binary moved is exactly the failure this tool exists to prevent. And **`spawnSpec` takes
`{id, cwd}`, not a whole `Session`** — a launcher has no business reaching `s.file` or
`s.title`.

`spawnSpec` returns a spec; the *command* spawns. That purity is what makes the resume
tests possible without spawning anything. Do not "simplify" it by moving `spawn()` inside.

### Per-harness extraction

**`src/harness/claude.ts`** — glob `<root>/*/*.jsonl`, **exactly one level deep**.

| Field | Source |
|---|---|
| `id` | filename stem, validated as UUID |
| `cwd` | `cwd` on the first record that carries one |
| `title` | **last** `{"type":"ai-title","aiTitle":…}` — 158/176 (**90%**) |
| | → `last-prompt` → first non-sidechain user message |
| `branch` | `gitBranch` on the same record as `cwd` (phase C) |

**Title resolution is a bounded backwards read, and this is the design, not a contingency.**
Do not split the window into lines: `Buffer.lastIndexOf(Buffer.from('"ai-title"'))` on raw
bytes, expand to the enclosing line boundaries, and `JSON.parse` that one line. One parse
per file instead of ~40, and zero decoding of non-matching lines — **8 ms for the whole
corpus versus 238 ms**, with an identical answer.

64 KB is provably tight. The right metric is byte distance from EOF, not line index
(the earlier draft reasoned from line index, which is the wrong axis):

```
bytes from EOF to the start of the LAST ai-title line, over all 158 titled sessions:
  p50 13,171   p95 31,543   max 32,934        ← hard ceiling ≈ 33 KB
  within last 16KB:  90/158      within last 32KB: 157/158      within last 64KB: 158/158
```

Verified end-to-end against a full-file read: 64 KB gives **158/158 exact, 0 different**, at
2× headroom over the observed worst case. Structurally, only p50 10 / max 26 lines ever
follow the last `ai-title`.

Two guards, both easy to omit and both silent when wrong:

- **Giant lines.** The corpus contains a **1,103,132-byte single line**, and 67 lines exceed 64 KB. If a file ends inside one, the window holds no complete line boundary and the read returns `null` — indistinguishable from "no title", which silently falls through to a worse title. If the window contains no `\n` at all and the file is larger than the window, double it and retry to a 1 MB cap.
- **Partial first line.** Drop everything before the first `\n` in the window, or you get a `JSON.parse` failure that the `catch` swallows.

⚠️ **Do not recurse.** `<munged>/<uuid>/subagents/agent-*.jsonl` holds 54 subagent
transcripts that are not resumable sessions and whose ids `claude --resume` rejects. Depth-1
globbing excludes them structurally — no filename filter needed. Fixture required.

**`src/harness/codex.ts`** — `<root>/YYYY/MM/DD/rollout-*.jsonl` plus `archived_sessions/`.
Line 1 is `session_meta` and carries `payload.{id,cwd,git.branch}` and `cli_version`.

⚠️ **Line 1 is not small.** It carries `base_instructions`: **p50 15,414 bytes, p99 44,522,
max 47,515**. But the structural fields sit at the very front — `id` at max byte offset
**125**, `cwd` at max **322**. So phase A reads **1 KB positionally** and extracts `id`/`cwd`
by scanning for `"id":"` / `"cwd":"` without parsing the giant line. Verified **961/961
exact match** against a full `JSON.parse` of line 1. This alone cuts the structural pass
from 307 MB to 5 MB at 5× scale.

`git.branch` sits *after* `base_instructions` (p50 offset 15,259), so it is deferred to
phase C along with the title.

Title (phase C only): `~/.codex/session_index.jsonl` → `thread_name` if present, else first
`event_msg` with `payload.type === "user_message"`, **stopping at the first hit**.

That early exit sounds sufficient but isn't, which is why phase C matters: reaching the
first user message costs **p50 40 KB, p95 237 KB, max 1.4 MB** — 73.6 MB across the corpus
(13.9%), and 77 files (8%) have no user message at all and get read in full. Running that
over all 961 files is 193 ms; running it over 30 is free.

**`src/harness/droid.ts`** — `<root>/*/<uuid>.jsonl`. Line 1 `session_start` has everything.
Prefer `sessionTitle` unless it is literally `"New Session"`, else `title`. Ignore
`*.settings.json` siblings.

### Resume

```ts
// src/commands/resume.ts — the security boundary of this tool.
// 1. resolve prefix → exactly one Session (else exit 3 / 4)
// 2. session.cwd must be non-null, absolute, realpath'd, and an existing directory
// 3. resolve bin to an absolute path; if null → exit 5
// 4. echo resolved bin + args + cwd to STDERR (child owns stdout)
// 5. spawn(bin, args, { cwd: resolvedCwd, stdio: 'inherit' }); propagate child exit code
```

Setting `cwd` on the child is the one mechanism that works for all three harnesses: `codex`
has `-C/--cd` and `droid` has `--cwd`, but **Claude Code has no working-directory flag**
(`--add-dir` adds *additional* roots; session lookup still keys off process cwd).

**Non-TTY guard.** If `!process.stdout.isTTY`, print the resolved command and exit 0 rather
than spawning. Handing an interactive TUI a non-TTY hangs the caller until timeout — which
is what happens the moment an agent runs `convo resume` from a Bash tool, or a human runs
`convo resume x | tee log`.

## ⚠️ Gotchas discovered during research

**1. The munged directory name is not reversible — never un-munge it.**
`/Users/x/foo/bar` and `/Users/x/foo-bar` both munge to `-Users-x-foo-bar`. Real example:

```
-Users-jacobshiohira-projects-solana-orca-loopscale-program-library-rust-sdk-client
→ /Users/jacobshiohira/projects/solana/orca/loopscale-program-library/rust-sdk/client
```

Always read `cwd` from inside the file. Verified the forward direction holds for all 52
Claude directories (0 mismatches) — that confirms the scheme, it does not make it invertible.

**2. `session_index.jsonl` is not a session list.** Codex ships one that looks like exactly
the index we want; it holds **94 rows against 961 sessions**. Use it only to enrich titles.

**3. `ai-title` covers 90% of real Claude sessions, not 100%.** (Higher than the 70% in
revision 1, which was diluted by the 54 subagent files.) The fallback chain must be real,
and `titleSource` records which link fired — a human can tell a real AI title from a
truncated first prompt at a glance; a machine reader cannot.

**4. ~30% of sessions point at directories that no longer exist.** 11/39 Claude cwds and
33/90 Codex cwds are gone — deleted worktrees and merged feature branches. `resume` must
pre-flight and fail with "working directory no longer exists", not an `ENOENT` stack trace.
`list` marks them `⚠` rather than hiding them; the title is still the answer to "where did
I fix this?"

**5. Codex ids are UUIDv7, so fixed-width short ids do not work.** The leading hex is a
millisecond timestamp:

```
961 codex ids →  8-char prefixes: 823 distinct, worst collision 50 sessions
                12-char prefixes: 956 distinct, worst collision  2
176 claude ids →  8-char prefixes: 176 distinct (UUIDv4, fully unique)
                  4-char prefixes: 175 distinct
```

Use git-style **shortest unique prefix computed over the merged result set**, floor 4. Claude
lands at ~4 chars, Codex at ~10–12. Do **not** store a `shortId` on `Session` — it is derived
state on a record that `--json` makes a public contract.

**6. Codex sessions live in date directories, not project directories.** Grouping by project
requires reading `cwd` from all 961 files. No directory shortcut exists — hence the 1 KB
positional read in phase A.

**8. Claude subagent transcripts are not sessions.** 54 files live at
`<munged>/<uuid>/subagents/agent-*.jsonl` (21.6 MB). They have a different schema, carry no
`ai-title`, and their ids are rejected by `claude --resume`. A `**/*.jsonl` walk yields 230
files; a depth-1 glob yields exactly 176. `doctor` reports the count skipped.

**7. These files are being appended to right now.** Live sessions are writing to the store
while `convo` reads it. The last line of the file you most want to resume is the one most
likely to be a partial write, and `mtime` — the sort key — moves while you sort. Tolerate a
truncated final line without a trailing newline; never let it fail a file.

## 🔒 Trust boundaries

**Every field read out of a session file is untrusted input.** A `.jsonl` mixes model
output, content the agent ingested (repo files, web pages, tool stdout), and pasted user
content — all channels through which coding agents are routinely prompt-injected. `convo`
is a privilege-bearing sink for that data: it writes to a terminal and it execs a binary.

Store permissions confirm this is a content-derived risk, not a multi-user one
(`~/.claude/projects` and `~/.codex/sessions` are `0755` with `0600` files; `~/.factory/sessions`
is `0700`). Three validations sit between parse and sink. **All three reject zero legitimate
sessions on this machine today**, which is the ideal moment to add them.

**V1 — id validation.** `claude --resume` takes an *optional* value, so an id of
`--dangerously-skip-permissions` is not consumed as that flag's value — it becomes a
separate argv element. `spawn` without a shell prevents *shell* injection, not *argument*
injection. Codex has a global `-C/--cd`, Droid a `--cwd`. Mitigation: validate every id
against a strict UUID pattern at parse time; cross-check Codex/Droid in-file ids against
their filename stems (currently 961/961 and 42/42 match); always spawn the resolved
canonical id, never the user's raw input. Sessions failing validation are dropped from
`list` and reported by `doctor`.

**V2 — cwd validation.** `cwd` is attacker-influenceable and launching a harness in a
directory *is* an execution primitive: all three load project-scoped config from cwd
(`.claude/settings.json` defines hooks that run shell commands; also `.mcp.json`,
`CLAUDE.md`, `AGENTS.md`). Mitigation: require absolute; `realpath` it and use the resolved
path for both the check and the spawn, so a symlink cannot aim them at different places;
require it to be an existing directory. If the resolved path is outside `$HOME`, or inside
any harness store root, require `--yes`.

Deliberately **not** requiring a y/n confirmation on every resume — that would destroy the
one-command UX which is the entire point, and resuming a session means returning to a
directory you already worked in. The guard fires only on the unusual case.

**V3 — output sanitization.** **45 of 176 Claude files (26%) and ~8% of sampled Codex files
contain raw ESC bytes**, and the title fallback chain reads message text directly. `\r` lets
one row overwrite another and hide it; `\x1b[2K\x1b[1G` makes displayed output differ from
what `resume` will actually use; OSC 52 writes the user's clipboard. Mitigation: one shared
`sanitizeCell` strips C0/C1 controls, DEL, ESC, and bidi overrides (U+202A–U+202E,
U+2066–U+2069) from `title`, `cwd`, `branch`, and `id` before anything reaches stdout.
`--json` emits raw values (JSON re-escapes safely) with a README note that `jq -r` back to a
terminal reintroduces the risk.

**Binary resolution.** `spawn('claude', …)` resolves via `$PATH`, and `claude`/`droid` live
in user-writable `~/.local/bin`. Resolve to an absolute path once and display it, so a
planted shim is visible. `CONVO_<HARNESS>_BIN` overrides, which also makes resume
end-to-end testable against a stub script.

**Read-only, qualified.** `list` and `doctor` never write to, move, or truncate a store —
locked in by a test that hashes and `stat`s a fixture store before and after. `resume` is
*not* read-only: it launches a harness that immediately appends to that session's file.
Phase 4's index goes under `~/.local/state/convo/` at `0600`, never inside a harness store.

## Node & TypeScript constraints

These fail at **runtime**, not typecheck, and each has bitten this style of project before:

- **`engines.node: ">=22.18"`** — type stripping was flag-gated below 22.18/23.6, so a
  `#!/usr/bin/env node` shebang on 22.6–22.17 fails outright. (The sibling repo has this
  latent bug at `>=22.6`; do not inherit it.)
- **Every relative import carries `.ts`** (`./types.ts`). Node's ESM loader does no
  extension resolution.
- **Every type-only import is `import type`.** A plain `import { Session }` throws
  `SyntaxError: does not provide an export named 'Session'`, because stripping leaves the
  binding in place.
- **`tsconfig.json` is a Phase 1 deliverable**, with `erasableSyntaxOnly` (makes enums and
  parameter properties a compile error rather than a runtime surprise),
  `verbatimModuleSyntax` (catches the `import type` rule), `allowImportingTsExtensions`, `noEmit`.

## Implementation Phases

### Phase 1 — Skeleton, Claude harness, safety primitives

Mirror `~/projects/harness-request-analyzer`: Node ≥22.18, TS via type stripping, **zero
runtime dependencies**, no build step, `node --test`.

- `git init`; `package.json` (`type: module`, `bin.convo`, `files`, test script), `tsconfig.json`, `.gitignore`
- `bin/convo.mjs` — warning suppression + **top-level catch** printing `convo: <message>` to stderr, exit 1
- `src/roots.ts` — honors `CLAUDE_CONFIG_DIR` / `CODEX_HOME`; roots injectable so tests point at fixtures instead of monkeypatching `homedir()`
- `src/jsonl.ts` — positional `read(buf, 0, len, pos)` helpers (`head(file, n)`, `tail(file, n)`), tolerant of a truncated final line, with a **per-file byte cap**. Prefer `fs.promises` over sync — not for per-call overhead but because sync serializes and is 55% slower here. Skip `readline`: the design reads 1 KB–64 KB windows, so streaming buys nothing
- `src/pmap.ts` — bounded-concurrency map, limit 16
- `src/text.ts` — `sanitizeCell`, `truncate` (with ellipsis), `abbreviate`, `pad`
- `src/harness/claude.ts`, `src/commands/list.ts`

**Done when:** `convo --harness claude` lists exactly **176** sessions with resolved cwd,
title, and `titleSource`, and zero subagent transcripts.

### Phase 2 — Codex and Droid, merge, doctor

- `src/harness/{codex,droid}.ts`; `src/harness/index.ts` registry
- Merge, sort `updatedAt desc` **with an `id` tiebreak** — mtime ties are routine, not theoretical
- `src/commands/doctor.ts`
- Adversarial fixture corpus per harness: empty file; only `\n`; line 1 valid + line 2 truncated mid-JSON with no trailing newline; **a file being appended to concurrently**; `cwd` absent; `cwd` relative; non-UUID filename; `.settings.json` sibling; symlink and broken symlink; a `subagents/` directory; non-UTF8 bytes; a single-line 100 MB file
- Failure isolation tested at three levels: bad **line** → skip line; bad **file** → skip file, record `Problem`; dead **harness** → skip harness, **still list the other two**

**Done when:** bare `convo` lists all three harnesses merged, and every adversarial fixture
degrades exactly one unit without affecting the rest.

### Phase 3 — Resume, filters, JSON

- Positional query (case-insensitive over title + cwd + branch), `--harness` (repeatable), `-n` (**validated positive integer** — `parseArgs` has no numeric type, and `slice(0, NaN)` silently returns empty), `--include-empty`
- `--json` envelope: `{ schemaVersion: 1, command, data, warnings }`, with `updatedAtIso` alongside epoch ms and **no column truncation**
- `resume` with prefix resolution, the V1–V3 validations, non-TTY guard, absolute binary resolution, child exit-code propagation
- **Dispatch rule:** treat `argv[0]` as a command only if it is in an explicit `COMMANDS` set, else splice in `list` — otherwise `convo --harness claude` hits `default:` and errors. This is the trickiest logic in the tool; test it directly.
- **stdout carries requested data only**; warnings, the resume banner, and empty-state messages go to stderr. Handle **EPIPE** so `convo | head -5` exits 0 quietly.
- Exit codes: `0` ok · `1` internal · `2` usage · `3` no matches · `4` ambiguous prefix (candidates emitted) · `5` harness binary unavailable. `resume` propagates the child's status, so every convo error must be raised *before* spawn.

**Done when:** `convo resume <prefix>` lands in the right conversation for all three
harnesses, and `convo --json | jq` works.

### Phase 4 — Follow-ups (explicitly out of scope)

- **Full-text search** (`convo search`) via `node:sqlite` FTS5, mtime-keyed incremental refresh. Requires the redaction pass below.
- **`convo show`** — deliberately deferred: three independent renderers against three undocumented schemas. Prerequisite: a redaction pass. Pattern-scanning the corpus found **178 files with secret-shaped assignments**, 55 with `sk-…` shapes, and **37 with Solana keypair byte arrays** — the highest-consequence class here, since a leaked one is unrecoverable. `show` without redaction is a secret firehose into terminal scrollback, screen shares, and pastebins.
- **`--fork`** — claude (`--fork-session`) and droid (`--fork`) only; codex has no equivalent.
- **`skills/convo/SKILL.md`** so a coding agent knows the surface and the exit codes.
- **OpenCode adapter** — `~/.local/share/opencode/opencode.db`; `session` table already has `id`, `directory`, `title`, `time_updated`. 4 sessions today.
- **Amp** — threads are server-side; needs `amp threads list`, so it cannot be scanned offline.
- **Cursor / Windsurf / Antigravity** — chats live in VS Code `state.vscdb` blobs and resume through a GUI, not a directory. Does not match the stated pain.
- **Trigger for extracting a shared package:** if `harness-request-analyzer` grows session correlation (cost and token counts per conversation — neither tool can answer that alone and both hold half), extract `harness-stores` covering root resolution, discovery, and the `Session` type. Not before.

## Acceptance Criteria

### Functional
- [ ] Bare `convo` lists all three harnesses merged, newest first, with a deterministic `id` tiebreak
- [ ] Claude lists exactly 176 sessions — no `subagents/` transcripts
- [ ] Sessions with unresolvable or missing `cwd` are **listed and marked**, never dropped
- [ ] `titleSource` is populated for every session with a title; no blank title cells
- [ ] Positional query, `--harness` (repeatable, OR'd), `-n`, `--include-empty` filter as documented
- [ ] `-n abc` is a usage error, not a silently empty list
- [ ] `convo resume <prefix>` launches the correct binary in the correct directory for all three harnesses
- [ ] Short ids are shortest-unique-prefix over the merged set; ambiguous input lists candidates, exit 4
- [ ] A populated store with no binary on PATH still lists; only `resume` fails, exit 5
- [ ] `resume` on a stale cwd fails with a readable message, not `ENOENT`
- [ ] `doctor` reports store root, binary path, counts, and every `Problem`

### Non-functional
- [ ] Zero runtime dependencies, no build step, Node ≥22.18
- [ ] Bare `convo -n 30` completes in **< 250 ms p95 cold** at 1× and **< 500 ms p95 cold** at 5×
- [ ] Bare `convo -n 30` reads **< 30 MB total** — assert the byte count in a test. This is the leading indicator; wall clock is the lagging one, and a byte budget does not drift with hardware
- [ ] `convo --json` (every row hydrated) < 500 ms p95 at 1× — the one path that legitimately pays full price
- [ ] Peak RSS < 150 MB; concurrency bounded at 16; no unbounded `Promise.all` over file reads
- [ ] Per-file byte cap enforced; a 100 MB single-line fixture does not stall the scan
- [ ] A truncated final line (concurrent write) degrades nothing
- [ ] One bad line degrades one session; one bad file degrades one session; one dead harness still lists the other two
- [ ] `convo | head -1` exits 0 (no EPIPE throw)
- [ ] stdout in `--json` is exactly one JSON value, including on error paths
- [ ] `list` and `doctor` leave a fixture store byte-identical (hash + `stat` assertion)

### Security
- [ ] Non-UUID ids are dropped and reported, never spawned
- [ ] Codex/Droid in-file id matches filename stem, else dropped
- [ ] `cwd` is absolute, `realpath`-resolved, and an existing directory before spawn
- [ ] A cwd outside `$HOME` or inside a store root requires `--yes`
- [ ] No control character, ESC, or bidi override reaches a TTY from any command
- [ ] `resume` displays the resolved absolute binary path
- [ ] `resume` without a TTY prints the command and exits rather than spawning

## Risks

| Risk | Mitigation |
|---|---|
| Harness formats change silently | Per-harness modules; `producerVersion` captured; `doctor` surfaces parse failures; adversarial fixtures. Fixtures pin *behavior*, so also record measured baselines (176/961/42, 158 ai-titles, 94 index rows) in `docs/formats.md`, regenerable from `doctor --json` |
| Session content is hostile | V1–V3 validations above; all three reject 0 legitimate sessions today |
| Corpus outgrows the no-index bet | Two-phase scan is 60 ms at 1× / 190 ms at 5× cold, leaving ~20× headroom before 1 s; ~500 lines to rewrite behind the same command surface if it ever runs out |
| Benchmarks came from one machine | The recommended design reads 6.4 MB where the naive one reads 218 MB, so on slower disks the margin *widens*. Byte-budget criteria rather than wall-clock ones keep this honest |
| `resume` lands somewhere unexpected | cwd realpath + containment + existence check, resolved binary displayed before spawn |

## References

### Internal
- `~/projects/harness-request-analyzer/` — same author, same domain, conventions mirrored
  - `bin/hra.mjs` — entry point + ExperimentalWarning suppression
  - `src/cli.ts` — `parseArgs` dispatch and `USAGE` style
  - `src/commands/format.ts` — `pad`/`padLeft` helpers (note: **not** in `ls.ts`)
  - `src/config.ts` — `xdg()` root-resolution pattern to follow in `src/roots.ts`
  - `src/store/db.ts` — `node:sqlite` style, for Phase 4
  - Deviations taken deliberately: empty-state message goes to **stderr** (sibling uses stdout); `engines` raised to 22.18; top-level error handler added; `-n` validated
- `~/projects/conversation-aggregator/` — target directory

### Harness CLI surfaces verified
- `claude --resume [value]`, `--fork-session`; **no** cwd flag; `--resume` takes an *optional* value
- `codex resume [SESSION_ID]`, `--last`, `--all`; global `-C/--cd <DIR>`; no fork
- `droid --resume [sessionId]`, `--fork <sessionId>`, `--cwd <path>`, `droid search <query>`
