/**
 * POSIX shell quoting for one argv word. The single definition both the plan preview (`show`) and the SSH executor
 * use, so what the owner approves is byte for byte the command line that runs.
 */
export const quote = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`);

/** argv as one POSIX shell command line. */
export const quoteArgv = (argv: string[]) => argv.map(quote).join(' ');
