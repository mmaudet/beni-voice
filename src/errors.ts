export function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

/** What a service that ran out of time did, after its name: "did not answer within 5 s". */
export function describeTimeout(timeoutMs: number): string {
  return `did not answer within ${String(timeoutMs / 1000)} s`;
}

export function isMissingCommandError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
