/* errors.mjs — exit codes and the error type every command throws (cli.mjs turns it into output). */
export const EXIT = { OK: 0, INVALID: 1, USAGE: 2, UNREACHABLE: 3, API: 4, IO: 5 };

export class CliError extends Error {
  constructor(code, exit, message, details) { super(message); this.code = code; this.exit = exit; this.details = details; }
}
export const usageError = msg => new CliError('USAGE', EXIT.USAGE, msg);
