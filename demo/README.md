# Demo

`convo.cast` is an [asciicast v2](https://docs.asciinema.org/manual/asciicast/v2/)
recording of a real session against a 1,198-conversation store.

```sh
asciinema play demo/convo.cast          # play in a terminal
agg demo/convo.cast demo/convo.gif      # render to GIF
```

No asciinema required to read it: `convo-session.txt` is the same session as plain text.

**Provenance.** Every block of output in the recording is captured verbatim from `convo`
running against the live stores — nothing is mocked, retouched, or hand-written. The only
synthesized part is the inter-keystroke timing, so the file plays back at a readable pace
rather than dumping instantly.

## What it shows

| Command | Point |
| --- | --- |
| `convo -n 8` | One list across Claude Code, Codex, and Droid, newest first |
| `convo kelpfarm --harness codex -n 5` | Substring match on a project, scoped to one harness |
| `convo timelock -n 3` | Finding a conversation by something you remember saying |
| `convo doctor` | Store roots, resolved binary paths, session counts |
| `convo resume 0f51c` | Refusing cleanly when the working directory is gone |

That last one is the common case, not an edge case: roughly 30% of a mature store points at
deleted worktrees and merged branches. Those rows stay in the listing, because the title is
usually what you were looking for.
