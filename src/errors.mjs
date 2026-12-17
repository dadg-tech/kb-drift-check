export class CliError extends Error {
  constructor(message, { exitCode = 2, hint = '' } = {}) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
    this.hint = hint;
  }
}
