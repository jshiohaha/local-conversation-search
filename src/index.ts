/**
 * Public surface, for anything that wants the data rather than the table.
 * Commands parse argv, call these, and format — they do no IO of their own.
 */
export { allHarnesses, scanAll, hydrateAll, markCwdExists } from './harness/index.ts';
export { defaultRoots } from './roots.ts';
export { EXIT } from './exit.ts';
export type {
  Harness,
  HarnessName,
  Problem,
  ScanResult,
  Session,
  SpawnSpec,
  TitleSource,
} from './types.ts';
