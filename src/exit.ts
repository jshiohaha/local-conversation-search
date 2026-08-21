/**
 * Exit codes an agent or a shell script can branch on.
 *
 * NO_MATCH is 3 rather than grep's 1 so that 1 stays reserved for "convo itself
 * broke". `resume` propagates the child's status once it spawns, so every convo
 * error must be raised before the spawn.
 */
export const EXIT = {
  OK: 0,
  INTERNAL: 1,
  USAGE: 2,
  NO_MATCH: 3,
  AMBIGUOUS: 4,
  HARNESS_UNAVAILABLE: 5,
} as const;
