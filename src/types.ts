// Type aliases only. `erasableSyntaxOnly` makes enums, namespaces, and parameter
// properties a compile error, because none of them survive Node's type stripping.

export type HarnessName = 'claude' | 'codex' | 'droid';

export type TitleSource =
  | 'ai-title'
  | 'session-title'
  | 'last-prompt'
  | 'first-user-message'
  | 'thread-name';

/** One resumable conversation, normalised across harnesses. */
export type Session = {
  harness: HarnessName;
  /** Validated UUID. Never a filename stem taken on trust — it reaches argv. */
  id: string;
  /**
   * Absolute path, read from inside the file. Never reconstructed from the
   * munged directory name, which is lossy: /a/foo/bar and /a/foo-bar both
   * munge to -a-foo-bar.
   */
  cwd: string | null;
  /** Pre-flighted. ~30% of the corpus is false — deleted worktrees and branches. */
  cwdExists: boolean;
  title: string | null;
  titleSource: TitleSource | null;
  branch: string | null;
  /** File mtime, epoch ms. */
  updatedAt: number;
  /**
   * Whether the session has any real user message. Resolved during hydration,
   * so the empty filter must run AFTER hydrate — not before.
   */
  hasUserMessage: boolean;
  file: string;
};

export type ProblemKind =
  | 'bad-id'
  | 'no-cwd'
  | 'unparseable'
  | 'empty'
  | 'symlink'
  | 'unreadable';

export type Problem = {
  harness: HarnessName;
  file: string;
  kind: ProblemKind;
  detail: string;
};

/**
 * Two channels. `doctor` cannot report failures that a bare Session[] never
 * returns, and the "one bad file degrades one session" guarantee needs
 * somewhere for the failure to land.
 */
export type ScanResult = { sessions: Session[]; problems: Problem[] };

export type SpawnSpec = { bin: string; args: string[]; cwd: string };

export type Detection = {
  storeRoot: string;
  storePresent: boolean;
  /** Absolute path, or null when the binary is not on PATH. */
  binary: string | null;
};

export type Harness = {
  name: HarnessName;
  detect(): Detection;
  /** Phase A: structural fields for every session. Cheap, bounded reads. */
  scan(): Promise<ScanResult>;
  /**
   * Phase C: expensive fields, for displayed rows only. Mutates the given
   * sessions in place — the merged list and any working set share identity by
   * design. Owns: title, titleSource, branch, hasUserMessage.
   * Idempotent: re-hydrating an already-hydrated session is a no-op.
   */
  hydrate(sessions: Session[], problems: Problem[]): Promise<void>;
  /**
   * Pure. The command spawns, not the harness — that is what makes this
   * testable without launching anything.
   */
  spawnSpec(target: { id: string; cwd: string }): SpawnSpec;
};
