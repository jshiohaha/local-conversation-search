# convo

Every AI-harness conversation on your machine, in one list, from anywhere.

Your sessions are stored per-harness and keyed by working directory. To resume one you have
to already know which harness it was and which directory you were in. `convo` joins both axes.

```
$ convo kelpfarm -n 6
HARNESS  ID        WHEN   PROJECT                          TITLE
claude   cf86      33m    solana/orca/kelpfarm             Birdeye cost optimization PRs
claude   7805d     23h    solana/orca/kelpfarm             File structure from wavebreak
claude   1d01      3d     solana/orca/kelpfarm/crates/te…  Telemetry crate OTEL setup
codex    01a0      4d     solana/orca/kelpfarm             Compare tip update patterns
claude   99e0      8d     solana/orca/kelpfarm             Add Codama-generated Rust client
codex    019ff2a   10d    solana/orca/kelpfarm             Add generated client validation

$ convo resume cf86
→ /Users/you/.local/bin/claude --resume cf868173-76cf-4e3e-a42f-33d51ebc3166
  in /Users/you/projects/solana/orca/kelpfarm
```

And `convo sync` exports the whole history to one directory as markdown, so it's greppable
without any tool at all:

```
$ convo sync
1142 exported, 0 unchanged — 108.0 MB into /Users/you/conversations

$ rg "sqrt_price" ~/conversations
```

Supports **Claude Code**, **Codex**, and **Droid** (Factory). Zero runtime dependencies, no
build step, nothing to compile.

There's a recorded terminal session in [`demo/`](demo/) — `demo/convo.cast` to play, or
`demo/convo-session.txt` to just read.

## Requirements

Node **22.18 or newer**. The TypeScript sources run directly via Node's built-in type
stripping, so there is nothing to install and nothing to build.

## Install

```sh
git clone <this repo> && cd conversation-aggregator
npm link          # puts `convo` on your PATH
```

Or run `node bin/convo.mjs …` directly.

## Use

List everything, newest first:

```sh
convo
```

Filter by a substring of the title, working directory, or branch — whichever you remember:

```sh
convo timelock
convo kelpfarm --harness codex
convo -n 50
```

Resume one. `convo` launches the right harness in the right directory:

```sh
convo resume cf86
```

Ids are shortest-unique-prefix, git-style, so you only type what's needed. Pass any longer
prefix if you prefer.

## Archive everything

`convo sync` exports every conversation to a central directory as markdown — one file per
session, laid out `<harness>/<project>/<date>-<title>-<id>.md`, so the whole history is
browsable and greppable in one place.

```sh
convo sync                    # ~/conversations, or $CONVO_ARCHIVE
convo sync --no-tools         # prose only, no tool calls
convo sync --commit           # git-commit the archive afterwards
```

It is **incremental**: a session whose store file hasn't changed since its last export is
skipped, so re-running is cheap and idempotent. A full first run over 1,198 sessions takes
about a minute; subsequent runs are near-instant. Sessions with nothing in them — 56 here,
mostly abandoned Codex starts — are not exported at all, so 1,142 files come out.

Re-syncing picks up both *new* conversations and ones that **changed** — a session you
continued yesterday is re-exported, not skipped. And because a conversation's filename
encodes its title and date, both of which move as the harness refines a title or you resume
on a later day, `sync` identifies each export by the session id in its front matter and
removes the stale name. One conversation is always exactly one file.

Each file opens with front matter and a ready-to-paste resume line:

```markdown
---
harness: claude
id: 9c207abc-10a2-4d34-bff2-8911717c033b
cwd: "/Users/you/projects/solana/orca/loopscale-program-library"
branch: "main"
updated: 2026-08-13T19:51:21.277Z
turns: 34
resume: "convo resume 9c20"
---

# Fix timelock account decoding byte mismatch
```

Tool calls and their output are included by default, in collapsed `<details>` blocks, with
each payload capped so one enormous result can't dominate a file.

### ⚠ Size and secrets

Including tool output changes both numbers substantially:

| | Size | Files with secret-shaped strings |
| --- | ---: | ---: |
| `convo sync` (with tools) | **108 MB** | **168 of 1,142** |
| `convo sync --no-tools` | 24 MB | 26 of 1,142 |

Secrets live overwhelmingly in what the *agent read* — file contents, environment dumps,
command output — not in what you and the model said. `sync` **warns and does not redact**:
it lists every exported file that matched, so you can act before committing.

The archive is initialised as a git repo with **no remote and a `pre-push` hook that refuses
to push**, because secrets are hard to remove from git history once published. If you mean
to publish it, delete `.git/hooks/pre-push`.

### Options

```
convo [query] [--harness N] [-n 30] [--include-empty] [--json]
convo resume <id-prefix> [--yes] [--json]
convo doctor [--json]
convo sync   [--dir P] [--no-tools] [--force] [--commit] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--harness <name>` | `claude`, `codex`, or `droid`. Repeatable. |
| `-n, --limit <N>` | Rows to show. Default 30. |
| `--include-empty` | Include sessions with no user message. |
| `--json` | Machine-readable envelope on stdout. |
| `--yes` | Allow resuming into an unusual working directory. |
| `--dir <path>` | Archive directory for `sync`. Default `~/conversations`. |
| `--no-tools` | Export prose only, omitting tool calls and output. |
| `--force` | Re-export everything, not just what changed. |
| `--commit` | Git-commit the archive after syncing. |

`⚠` marks a session whose working directory no longer exists — a deleted worktree or a
merged branch. Roughly 30% of a mature store looks like this. Those rows are still listed,
because the title is often exactly what you were looking for.

### Exit codes

| Code | Meaning |
| ---: | --- |
| 0 | Success |
| 1 | Internal error |
| 2 | Usage error |
| 3 | No matches |
| 4 | Ambiguous id prefix (candidates printed) |
| 5 | Harness binary not available |

`convo resume` propagates the harness's own exit status once it launches.

### Scripting

stdout carries data; everything else goes to stderr, so pipes stay clean.

```sh
convo --json | jq -r '.data[] | select(.harness=="codex") | .cwd' | sort -u
convo resume cf86 | cat             # the shell command, safely quoted
convo resume cf86 --json            # { bin, args, cwd, shell }
```

In a non-TTY, `convo resume` prints the command rather than launching — an interactive TUI
handed a non-TTY would otherwise hang the caller.

## How it works

A two-phase scan, no index, no daemon, no background process.

- **Phase A** reads a small bounded window from every session file to get id, working
  directory, and mtime. Codex needs 1 KB; Claude and Droid a little more.
- **Phase B** filters and sorts.
- **Phase C** resolves titles for the ~30 rows actually being displayed.

Titles are the expensive field, so fetching only the ones you'll see is what keeps this
fast. Over a 1,198-session, 645 MB store a bare listing reads **25 MB** and finishes in about
**120 ms**. A corpus-wide query costs more (~0.9 s), because matching on titles and branches
means hydrating everything — a slow correct answer beats a fast wrong one.

A query is the exception: matching on titles and branches means resolving them for every
session, so `convo <query>` hydrates the whole corpus rather than a slab. That is the slow
path by choice — searching only recent sessions made results depend on `-n`, which is a
wrong answer rather than a slow one.

The scan is CPU-bound, not I/O-bound: reading every byte of that store costs ~5 ms, while
decoding those bytes into JS strings costs ~240 ms. Everything here is built to decode as
little as possible.

### How `sync` decides what to write

`sync` reads full transcripts, so it skips as much as it can:

- A session whose store file hasn't changed since its export was written is skipped entirely.
- Everything else — new conversations *and* ones you continued — is re-rendered.
- Each export is identified by the **session id in its front matter**, never by its filename.

That last point is what keeps the archive clean. A filename encodes the title and the date,
and both move: the harness refines an `ai-title`, or you resume a conversation on a later
day. Matching on filenames leaves an orphan behind every time. Matching on the id means one
conversation is always exactly one file, and a future change to the naming scheme migrates
itself.

### Environment

| Variable | Purpose |
| --- | --- |
| `CLAUDE_CONFIG_DIR` | Override the Claude Code store root. |
| `CODEX_HOME` | Override the Codex store root. |
| `CONVO_CLAUDE_BIN` etc. | Pin a harness binary to an absolute path. |
| `CONVO_ARCHIVE` | Where `convo sync` writes. Default `~/conversations`. |

## Safety

`convo` reads files that contain your prompts, pasted source, and whatever your agents
ingested — and it turns strings out of those files into a process launch. So it treats every
parsed field as untrusted:

- **Session ids are validated as UUIDs** before reaching `argv`. `claude --resume` takes an
  *optional* value, so an id like `--dangerously-skip-permissions` would arrive as its own
  flag; `spawn` without a shell prevents shell injection, not argument injection.
- **Working directories are resolved with `realpath`** and checked before use, and the same
  resolved path is used for both the check and the launch. Launching a harness in a
  directory is an execution primitive — all three load project config from `cwd`.
- **Control characters, ANSI escapes, and bidi overrides are stripped** from anything
  printed. About a quarter of real session files contain raw `ESC` bytes; `\r` alone lets one
  row overwrite and hide another.
- **The printed shell form is single-quoted** and wrapped in `(cd -- … && exec …)`, so a
  failed `cd` cannot fall through to launching in the wrong directory. Four real working
  directories on this machine contain spaces.

`convo list` and `convo doctor` never write to a harness store — there is a test that hashes
a fixture store before and after to keep it that way. `convo resume` is not read-only: it
launches a harness, which appends to that session.

## Development

```sh
npm test        # node --test, fixture-based
npm run typecheck
```

Tests point the store roots at a temporary fixture tree, so they never touch your real
sessions. Store roots, harnesses, binaries, and `sync`'s output sink are all injectable,
which is what keeps the command layer testable without reaching for globals.

The adversarial fixtures cover the things that actually broke during review:

| Fixture | What it guards |
| --- | --- |
| Truncated final line | A live harness appending while you read |
| Multi-byte char across a 64 KB boundary | Silent UTF-8 corruption inside valid JSON |
| `ai-title` >64 KB from EOF | A title reported absent along with its fallback |
| 200 KB single line | The bounded tail read failing to find any line boundary |
| Unreadable file among good ones | One bad file zeroing out a whole harness |
| Harness root vanishing mid-scan | One dead adapter taking the others with it |
| Retitled / re-dated / legacy-named export | One conversation occupying two files |
| Non-UTF8 bytes, symlinks, subagent transcripts | Files that are not sessions |
| Content full of backticks | Breaking out of a markdown code fence |

## Not supported yet

- **Full-text search** across message bodies — though `convo sync` plus `grep -r
  ~/conversations` covers most of it today.
- **Redaction.** `sync` warns about secret-shaped strings; it does not rewrite them.
- **OpenCode** (SQLite store) and **Amp** (server-side threads).
- **Cursor / Windsurf / Antigravity** — those resume through a GUI, not a directory, so they
  don't fit the problem this solves.

## License

MIT
