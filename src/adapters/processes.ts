import { spawn } from 'node:child_process';

import { describeError, isMissingCommandError } from '../errors.ts';

export type ProcessResult =
  { readonly ok: true; readonly stdout: Buffer } | { readonly ok: false; readonly error: string };

export interface ProcessOptions {
  readonly input?: string | Uint8Array;
  /** The command's environment, or this process's when left out. */
  readonly env?: NodeJS.ProcessEnv;
  /** Aborting it kills the process. */
  readonly signal: AbortSignal;
}

/** Runs a command to completion. A missing command or a failure comes back as an error. */
export function runProcess(
  command: string,
  args: readonly string[],
  options: ProcessOptions,
): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: 'pipe',
      env: options.env ?? process.env,
      signal: options.signal,
    });
    const stdout: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.stdin.on('error', () => {
      // A command may stop reading early; its exit status says why.
    });
    child.on('error', (error) => {
      resolve({ ok: false, error: describeProcessError(command, error) });
    });
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve({ ok: true, stdout: Buffer.concat(stdout) });
        return;
      }
      resolve({ ok: false, error: describeFailedExit(command, stderr, code, signal) });
    });
    child.stdin.end(options.input);
  });
}

export function describeProcessError(command: string, error: unknown): string {
  return isMissingCommandError(error) ? `${command} is not installed` : describeError(error);
}

/** Why a command failed: what its stderr says, or else how it stopped. */
export function describeFailedExit(
  command: string,
  stderr: string,
  code: number | null,
  signal: NodeJS.Signals | null,
): string {
  return (
    findReadableStderr(stderr) ?? `${command} stopped with ${signal ?? `exit code ${String(code)}`}`
  );
}

/** Keeps the lines of a command's stderr that carry words, dropping terminal control output. */
function findReadableStderr(stderr: string): string | null {
  const lines = stderr
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => /\p{L}/u.test(line));
  return lines.length === 0 ? null : lines.join('; ');
}
