import type { Logger } from './conversation/ports.ts';

export function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

/**
 * For the catch of work that nobody waits for, which no caller could tell of a failure: logs it as
 * an error under the event, with its message only.
 */
export function makeFailureLogger(logger: Logger, event: string): (error: unknown) => void {
  return (error) => {
    logger.error(event, { message: describeError(error) });
  };
}

/** What a service that ran out of time did, after its name: "did not answer within 5 s". */
export function describeTimeout(timeoutMs: number): string {
  return `did not answer within ${String(timeoutMs / 1000)} s`;
}

/** Whether the error says that there is no such file, or no such command to run. */
export function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
