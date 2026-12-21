import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

import { ROOT } from './support.ts';

// What the end-to-end tests of the measuring command share: the command, run as a person runs it
// with `npm run measure`, and the figures of its lines.

/** What a line of the command's figures gives. */
export interface MeasuredLine {
  /** The elapsed time that the line is for, in seconds. */
  readonly seconds: number;
  readonly rmsDbfs: number;
  readonly peakDbfs: number;
  /** The highest probability of speech that the voice detector read in the half second. */
  readonly voice: number;
  /** The highest score for "Hé Beni" that the wake word detector read in the half second. */
  readonly wake: number;
}

const LINE_PATTERN =
  /^ *(\d+\.\d) s {2}rms +(-inf|-?\d+\.\d) dBFS {2}peak +(-inf|-?\d+\.\d) dBFS {2}voice (\d\.\d\d) {2}wake (\d\.\d\d)$/;

/** Reads a line of figures, or gives null for a line that is no such line. */
export function parseMeasuredLine(line: string): MeasuredLine | null {
  const match = LINE_PATTERN.exec(line);
  if (match === null) {
    return null;
  }
  const [, seconds = '', rms = '', peak = '', voice = '', wake = ''] = match;
  return {
    seconds: Number(seconds),
    rmsDbfs: Number(rms.replace('inf', 'Infinity')),
    peakDbfs: Number(peak.replace('inf', 'Infinity')),
    voice: Number(voice),
    wake: Number(wake),
  };
}

/**
 * The measuring command, run with node as `npm run measure` runs it, with these arguments and this
 * environment on top of the one of the tests, which a person's terminal would give.
 */
export class MeasureProcess {
  readonly exited: Promise<number | null>;
  readonly #cli: ChildProcessWithoutNullStreams;
  #stdout = '';
  #stderr = '';
  #lineTimes: number[] = [];
  #hasExited = false;

  constructor(args: readonly string[], env: Readonly<Record<string, string>>) {
    this.#cli = spawn(process.execPath, ['src/measure.ts', ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: 'pipe',
    });
    this.#cli.stdout.on('data', (chunk: Buffer) => {
      const receivedAt = performance.now();
      const text = chunk.toString();
      this.#stdout += text;
      for (let ends = text.split('\n').length - 1; ends > 0; ends -= 1) {
        this.#lineTimes.push(receivedAt);
      }
    });
    this.#cli.stderr.on('data', (chunk: Buffer) => {
      this.#stderr += chunk.toString();
    });
    this.exited = new Promise((resolve) => {
      this.#cli.on('close', (code) => {
        this.#hasExited = true;
        resolve(code);
      });
    });
  }

  get stdout(): string {
    return this.#stdout;
  }

  get stderr(): string {
    return this.#stderr;
  }

  /** The lines that it has printed on stdout so far, those that are whole. */
  get lines(): string[] {
    return this.#stdout.split('\n').slice(0, -1);
  }

  /**
   * When each of the lines reached the test, on the clock of performance.now(), as the recording
   * proxy times the requests that it gets, so that a line can be put before or after a request.
   */
  get lineTimes(): readonly number[] {
    return this.#lineTimes;
  }

  /** Sends Ctrl-C; its exit code tells how it went. */
  interrupt(): void {
    this.#cli.kill('SIGINT');
  }

  /**
   * Closes the end of a pipe that the test reads, as the reader of a pipeline does when it goes
   * away, such as `head -n 2` once it has its lines: what the command writes to it next fails.
   */
  closeReading(stream: 'stdout' | 'stderr'): void {
    this.#cli[stream].destroy();
  }

  /** Waits until isDone holds, at most limitMs, and fails at once if the command ends first. */
  async until(isDone: () => boolean, limitMs: number): Promise<void> {
    const deadline = Date.now() + limitMs;
    while (!isDone()) {
      if (this.#hasExited) {
        throw new Error(`the measuring command ended early; its output:\n${this.#describe()}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out; its output so far:\n${this.#describe()}`);
      }
      await sleep(50);
    }
  }

  #describe(): string {
    return `stdout:\n${this.#stdout}\nstderr:\n${this.#stderr}`;
  }
}
