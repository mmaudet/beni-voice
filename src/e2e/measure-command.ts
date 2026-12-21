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

/** What every figure of a measurement in tries says of how it was measured. */
export interface TriesLabel {
  /** What is measured, such as `end of "Hé Beni"`. */
  readonly measurement: string;
  readonly output: string;
  readonly microphone: string;
  readonly gainDb: number;
}

/** What the line of a try gives: how the try ended, and its figure if it measured one. */
export interface TryLine extends TriesLabel {
  /** The number of the try, which a try that is cut shares with the next. */
  readonly number: number;
  readonly outcome: 'measured' | 'no wake-up' | 'cut';
  /** The figure, in ms, of a try that measured one. */
  readonly tailMs: number | null;
}

/** What the line that sums the tries up gives. */
export interface SummaryLine extends TriesLabel {
  readonly wakeUps: number;
  readonly tries: number;
  /** In ms, or null when no try woke Beni. */
  readonly medianMs: number | null;
  readonly maximumMs: number | null;
}

const LABEL_PATTERN =
  '(?<measurement>.+?) {2}output (?<output>mac|robot) {2}microphone (?<microphone>mac|robot) ' +
  '{2}gain (?<gain>\\d+) dB';
const TRY_LINE_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}try +(?<number>\\d+) {2}` +
    '(?:tail (?<tail>\\d+) ms|(?<noWakeUp>no wake-up)|(?<cut>cut))$',
);
const SUMMARY_LINE_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}wake-ups (?<wakeUps>\\d+) of (?<tries>\\d+) ` +
    '{2}tail median (?:(?<median>\\d+) ms|none) {2}maximum (?:(?<maximum>\\d+) ms|none)$',
);

function readLabel(groups: Readonly<Record<string, string | undefined>>): TriesLabel {
  return {
    measurement: groups.measurement ?? '',
    output: groups.output ?? '',
    microphone: groups.microphone ?? '',
    gainDb: Number(groups.gain),
  };
}

/** Reads the line of a try, or gives null for a line that is not one. */
export function parseTryLine(line: string): TryLine | null {
  const groups = TRY_LINE_PATTERN.exec(line)?.groups;
  if (groups === undefined) {
    return null;
  }
  return {
    ...readLabel(groups),
    number: Number(groups.number),
    outcome:
      groups.tail !== undefined ? 'measured' : groups.cut !== undefined ? 'cut' : 'no wake-up',
    tailMs: groups.tail === undefined ? null : Number(groups.tail),
  };
}

/** Reads the line that sums the tries up, or gives null for a line that is not one. */
export function parseSummaryLine(line: string): SummaryLine | null {
  const groups = SUMMARY_LINE_PATTERN.exec(line)?.groups;
  if (groups === undefined) {
    return null;
  }
  return {
    ...readLabel(groups),
    wakeUps: Number(groups.wakeUps),
    tries: Number(groups.tries),
    medianMs: groups.median === undefined ? null : Number(groups.median),
    maximumMs: groups.maximum === undefined ? null : Number(groups.maximum),
  };
}

/** What the line of a try of the echo of the cue gives: how the try ended, and its figures if it measured. */
export interface CueTryLine extends TriesLabel {
  readonly number: number;
  readonly outcome: 'measured' | 'no echo' | 'cut';
  /** In ms, counted from the moment the cue was said, which a negative figure comes before. */
  readonly echoMs: number | null;
  /** In ms, of a try on the robot's output that measured one; null on the Mac's, which has none. */
  readonly takeMs: number | null;
}

/** The median and the maximum of a figure over the tries that gave it, null for no try. */
export interface FigureSummary {
  readonly medianMs: number | null;
  readonly maximumMs: number | null;
}

/** What the line that sums the tries of the echo of the cue up gives. */
export interface CueSummaryLine extends TriesLabel {
  readonly echoes: number;
  readonly tries: number;
  readonly echo: FigureSummary;
  /** Null for the Mac's output, whose line has no take. */
  readonly take: FigureSummary | null;
}

const CUE_TRY_LINE_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}try +(?<number>\\d+) {2}` +
    '(?:echo (?<echo>-?\\d+) ms(?: {2}take (?<take>\\d+) ms)?|(?<noEcho>no echo)|(?<cut>cut))$',
);
/** What the summary says of a figure: its median and its maximum, each a figure in ms or "none". */
function describeFigureSummary(name: string): string {
  return (
    `${name} median (?:(?<${name}Median>-?\\d+) ms|none) {2}` +
    `maximum (?:(?<${name}Maximum>-?\\d+) ms|none)`
  );
}
const CUE_SUMMARY_LINE_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}echoes (?<echoes>\\d+) of (?<tries>\\d+) {2}` +
    `${describeFigureSummary('echo')}(?: {2}(?<hasTake>)${describeFigureSummary('take')})?$`,
);

/** Reads the line of a try of the echo of the cue, or gives null for a line that is not one. */
export function parseCueTryLine(line: string): CueTryLine | null {
  const groups = CUE_TRY_LINE_PATTERN.exec(line)?.groups;
  if (groups === undefined) {
    return null;
  }
  return {
    ...readLabel(groups),
    number: Number(groups.number),
    outcome: groups.echo !== undefined ? 'measured' : groups.cut !== undefined ? 'cut' : 'no echo',
    echoMs: groups.echo === undefined ? null : Number(groups.echo),
    takeMs: groups.take === undefined ? null : Number(groups.take),
  };
}

/** Reads the line that sums the tries of the echo of the cue up, or gives null for another line. */
export function parseCueSummaryLine(line: string): CueSummaryLine | null {
  const groups = CUE_SUMMARY_LINE_PATTERN.exec(line)?.groups;
  if (groups === undefined) {
    return null;
  }
  const read = (name: string): number | null =>
    groups[name] === undefined ? null : Number(groups[name]);
  // The empty group of the pattern is there, empty, only when the line has the take's figures too.
  const hasTake = groups.hasTake !== undefined;
  return {
    ...readLabel(groups),
    echoes: Number(groups.echoes),
    tries: Number(groups.tries),
    echo: { medianMs: read('echoMedian'), maximumMs: read('echoMaximum') },
    take: hasTake ? { medianMs: read('takeMedian'), maximumMs: read('takeMaximum') } : null,
  };
}

/** The figures that a try of the range reads, as its line gives them. */
export interface RangeFigures {
  /** The level of the room's 2 s of silence, in dBFS. */
  readonly noiseDbfs: number;
  /** The level of the voice, in dBFS, which is minus infinity when no frame was heard as speech. */
  readonly rmsDbfs: number;
  readonly peakDbfs: number;
  /** The highest probability of speech, from 0 to 1. */
  readonly voice: number;
  /** The highest score for "Hé Beni", from 0 to 1. */
  readonly wake: number;
  /** The gap before the rest of the sentence, in ms; null for a try that has none (`none`). */
  readonly gapMs: number | null;
}

/** What the line of a try of the range gives: how it ended, and the figures that it read. */
export interface RangeTryLine extends TriesLabel {
  readonly number: number;
  readonly outcome: 'woke' | 'no wake-up' | 'cut';
  /** Null for a try that was cut; a try with no wake-up lists its figures all the same. */
  readonly figures: RangeFigures | null;
}

/** The median and the maximum of one figure over the tries that gave it, null for none. */
export interface RangeFigureSummary {
  readonly median: number | null;
  readonly maximum: number | null;
}

/** What the line that sums the tries of the range up gives. */
export interface RangeSummaryLine extends TriesLabel {
  readonly wakeUps: number;
  readonly tries: number;
  readonly noise: RangeFigureSummary;
  readonly rms: RangeFigureSummary;
  readonly peak: RangeFigureSummary;
  readonly voice: RangeFigureSummary;
  readonly wake: RangeFigureSummary;
  readonly gap: RangeFigureSummary;
}

/** A figure as the lines write it: a number, or `-inf` for a level with no sound in it. */
const NUMBER_PATTERN = '(?:-inf|inf|nan|-?\\d+(?:\\.\\d+)?)';

const RANGE_TRY_LINE_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}try +(?<number>\\d+) {2}(?:` +
    `(?<outcome>woke|no wake-up) {2}noise (?<noise>${NUMBER_PATTERN}) dBFS ` +
    `{2}rms (?<rms>${NUMBER_PATTERN}) dBFS {2}peak (?<peak>${NUMBER_PATTERN}) dBFS ` +
    `{2}voice (?<voice>\\d\\.\\d\\d) {2}wake (?<wake>\\d\\.\\d\\d) {2}gap (?:(?<gap>\\d+) ms|none)` +
    '|(?<cut>cut))$',
);

/** What the summary says of a figure: its median and its maximum, each in its unit or "none". */
function describeRangeFigureSummary(name: string, unit: string): string {
  const figure = (kind: 'Median' | 'Maximum'): string =>
    `(?:(?<${name}${kind}>${NUMBER_PATTERN})${unit}|none)`;
  return `${name} median ${figure('Median')} {2}maximum ${figure('Maximum')}`;
}

const RANGE_SUMMARY_LINE_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}wake-ups (?<wakeUps>\\d+) of (?<tries>\\d+) {2}` +
    [
      describeRangeFigureSummary('noise', ' dBFS'),
      describeRangeFigureSummary('rms', ' dBFS'),
      describeRangeFigureSummary('peak', ' dBFS'),
      describeRangeFigureSummary('voice', ''),
      describeRangeFigureSummary('wake', ''),
      describeRangeFigureSummary('gap', ' ms'),
    ].join(' {2}') +
    '$',
);

/** Reads a figure as a line writes it, which is a number, or `-inf`, `inf` or `nan`. */
function readNumber(text: string): number {
  return Number(text.replace('inf', 'Infinity'));
}

/** Reads the line of a try of the range, or gives null for a line that is not one. */
export function parseRangeTryLine(line: string): RangeTryLine | null {
  const groups = RANGE_TRY_LINE_PATTERN.exec(line)?.groups;
  if (groups === undefined) {
    return null;
  }
  const number = Number(groups.number);
  if (groups.cut !== undefined) {
    return { ...readLabel(groups), number, outcome: 'cut', figures: null };
  }
  return {
    ...readLabel(groups),
    number,
    outcome: groups.outcome === 'woke' ? 'woke' : 'no wake-up',
    figures: {
      noiseDbfs: readNumber(groups.noise ?? ''),
      rmsDbfs: readNumber(groups.rms ?? ''),
      peakDbfs: readNumber(groups.peak ?? ''),
      voice: Number(groups.voice),
      wake: Number(groups.wake),
      gapMs: groups.gap === undefined ? null : Number(groups.gap),
    },
  };
}

/** Reads the line that sums the tries of the range up, or gives null for a line that is not one. */
export function parseRangeSummaryLine(line: string): RangeSummaryLine | null {
  const groups = RANGE_SUMMARY_LINE_PATTERN.exec(line)?.groups;
  if (groups === undefined) {
    return null;
  }
  const read = (name: string): RangeFigureSummary => {
    const median = groups[`${name}Median`];
    const maximum = groups[`${name}Maximum`];
    return {
      median: median === undefined ? null : readNumber(median),
      maximum: maximum === undefined ? null : readNumber(maximum),
    };
  };
  return {
    ...readLabel(groups),
    wakeUps: Number(groups.wakeUps),
    tries: Number(groups.tries),
    noise: read('noise'),
    rms: read('rms'),
    peak: read('peak'),
    voice: read('voice'),
    wake: read('wake'),
    gap: read('gap'),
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
    // A key sent to a command that has ended breaks the pipe, which is not the test's to fail on.
    this.#cli.stdin.on('error', () => undefined);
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

  /**
   * Presses Enter, which starts a try. Its input is a pipe, not a terminal, so each line is Enter,
   * as the key reader of the command takes it.
   */
  pressEnter(): void {
    this.#cli.stdin.write('\n');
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
