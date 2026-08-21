import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HarnessName } from './types.ts';

/**
 * The only module that reads $HOME. Roots are overridable so tests can point at
 * a fixture tree instead of monkeypatching homedir().
 */
export type Roots = Record<HarnessName, string>;

export const defaultRoots = (env: NodeJS.ProcessEnv = process.env): Roots => {
  const home = env.HOME ?? homedir();
  // Both harnesses document these; honouring them also keeps tests honest.
  const claudeHome = env.CLAUDE_CONFIG_DIR ?? join(home, '.claude');
  const codexHome = env.CODEX_HOME ?? join(home, '.codex');
  return {
    claude: join(claudeHome, 'projects'),
    codex: join(codexHome, 'sessions'),
    droid: join(home, '.factory', 'sessions'),
  };
};

/** `codex resume` also keeps an archive tree next to the live one. */
export const codexArchiveRoot = (env: NodeJS.ProcessEnv = process.env): string =>
  join(env.CODEX_HOME ?? join(env.HOME ?? homedir(), '.codex'), 'archived_sessions');

export const codexIndexFile = (env: NodeJS.ProcessEnv = process.env): string =>
  join(env.CODEX_HOME ?? join(env.HOME ?? homedir(), '.codex'), 'session_index.jsonl');

/**
 * Lets `convo resume` be tested end-to-end against a stub, and lets anyone
 * running a harness through a wrapper point at it explicitly.
 */
export const binaryOverride = (
  name: HarnessName,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined => env[`CONVO_${name.toUpperCase()}_BIN`];
