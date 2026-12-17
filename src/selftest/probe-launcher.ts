import { spawn } from 'node:child_process';

import { isNotFoundError } from '../errors.ts';
import type { LauncherResult } from './probe-targets.ts';

/**
 * Runs the Twake launcher to completion, and gives what it printed on stdout, or how it failed: that
 * it is not installed or could not be started, that it did not finish in time, or the exit code or
 * the signal that it stopped with. Its stderr is never read, as it names the account's instance and
 * the path of the launcher's settings, so that nothing of it can reach a log or a report.
 */
export function runLauncher(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<LauncherResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const stdout: Buffer[] = [];
    const timer = setTimeout(() => {
      resolve({ ok: false, failure: { kind: 'timeout', afterMs: timeoutMs } });
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout.push(chunk);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        failure: { kind: isNotFoundError(error) ? 'not installed' : 'not started' },
      });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve(describeEnd(Buffer.concat(stdout), code, signal));
    });
  });
}

/** The result of a launcher that ran, from how it ended. */
function describeEnd(
  stdout: Buffer,
  code: number | null,
  signal: NodeJS.Signals | null,
): LauncherResult {
  if (code === 0) {
    return { ok: true, stdout: stdout.toString('utf8') };
  }
  return code === null
    ? { ok: false, failure: { kind: 'signal', signal: signal ?? 'a signal' } }
    : { ok: false, failure: { kind: 'exit', code } };
}
