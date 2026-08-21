#!/usr/bin/env node
// Entry point. Node >= 22.18 runs the TypeScript sources directly via type
// stripping, so there is no build step. The one ExperimentalWarning that
// relies on is noise for users, so drop just that.
const origEmit = process.emit;
process.emit = function (name, data, ...rest) {
  if (
    name === 'warning' &&
    data &&
    data.name === 'ExperimentalWarning' &&
    /Type Stripping|transform TypeScript/i.test(data.message)
  ) {
    return false;
  }
  return origEmit.call(this, name, data, ...rest);
};

const { main, UsageError } = await import('../src/cli.ts');
const { installEpipeGuard } = await import('../src/io.ts');
const { EXIT } = await import('../src/exit.ts');

installEpipeGuard();

// Without this, ordinary bad input (a bad --limit, an unknown flag) prints a
// stack trace. The sibling project gets away with an unguarded top level
// because nothing user-facing throws there; here plenty does.
try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  const usage = e instanceof UsageError || e?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION';
  process.stderr.write(`convo: ${e?.message ?? String(e)}\n`);
  process.exitCode = usage ? EXIT.USAGE : EXIT.INTERNAL;
}
