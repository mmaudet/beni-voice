import { isGainDb, MAX_GAIN_DB } from '../audio/gain.ts';
import { MEASUREMENTS, type MeasurementName } from './measurements.ts';

/** How many tries a measurement is run in when the command is not told, and the most that it takes. */
const DEFAULT_TRIES = 10;
const MAX_TRIES = 100;

/** What each measurement measures, as the usage says it, in lines that the usage indents. */
const DESCRIPTIONS: Readonly<Record<MeasurementName, readonly string[]>> = {
  'phrase-end': ['how long the end of "Hé Beni" keeps sounding'],
  'cue-echo': [
    "how long Beni's listening cue keeps coming back to the microphone after it is said,",
    'and, with the robot output, how long the robot takes to hand over its speaker',
  ],
};

const MEASUREMENT_INDENT = ' '.repeat(17);

/** The lines that say what each measurement measures, one after the other, under the usage's line. */
function describeMeasurements(): string {
  return MEASUREMENTS.map((name) => {
    const [first = '', ...rest] = DESCRIPTIONS[name];
    return [
      `${MEASUREMENT_INDENT}${name}: ${first}\n`,
      ...rest.map((line) => `${MEASUREMENT_INDENT}${' '.repeat(name.length + 2)}${line}\n`),
    ].join('');
  }).join('');
}

/** What the command prints for --help, and with each refusal of its arguments. */
export const MEASURE_USAGE =
  'Usage: npm run measure -- [<measurement>] [--tries <n>] [--gain <dB>]\n' +
  '  <measurement>  a measurement to run in tries, which Enter starts a try of and Space cuts:\n' +
  describeMeasurements() +
  '                 With none, it prints a line of figures for each half second, until Ctrl-C.\n' +
  `  --tries <n>    how many tries the measurement is run in: a whole number from 1 to ${String(MAX_TRIES)}\n` +
  `                 (${String(DEFAULT_TRIES)} by default)\n` +
  "  --gain <dB>    a trial gain for the microphone's frames, applied before the detectors read\n" +
  `                 them: a whole number of dB from 0 to ${String(MAX_GAIN_DB)} (0 by default)\n` +
  'In tries, Enter starts a try and the figure of each is printed as it ends. Space cuts the try\n' +
  'under way, which is listed and does not count. Ctrl-C stops.';

/** The measurement that the command runs in tries, and how many tries it is run in. */
export interface TriesRequest {
  readonly measurement: MeasurementName;
  readonly count: number;
}

/** What the arguments of the command ask for, or why they cannot be done. */
export type MeasureArguments =
  | {
      readonly kind: 'run';
      readonly gainDb: number;
      /** The measurement to run in tries; null for the half-second lines. */
      readonly tries: TriesRequest | null;
    }
  | { readonly kind: 'help' }
  | { readonly kind: 'invalid'; readonly error: string };

/** A value that an argument gives, or why it cannot be taken. */
type Parsed<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

const GAIN_FLAG = '--gain';
const TRIES_FLAG = '--tries';
const FLAGS = [GAIN_FLAG, TRIES_FLAG];

/** A whole number as it is written without a sign, a fraction, an exponent or a leading zero. */
const WHOLE_NUMBER = /^(0|[1-9]\d*)$/;

/**
 * Reads the arguments that follow `npm run measure --`: the measurement to run in tries, and
 * --tries and --gain with their value, as --gain 12 or --gain=12, in any order.
 */
export function parseMeasureArguments(args: readonly string[]): MeasureArguments {
  if (args.some((argument) => argument === '--help' || argument === '-h')) {
    return { kind: 'help' };
  }
  const values = new Map<string, string>();
  const measurements: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? '';
    const flag = FLAGS.find((name) => argument === name || argument.startsWith(`${name}=`));
    if (flag === undefined) {
      if (argument.startsWith('-')) {
        return invalid(`The measuring command does not take "${argument}".`);
      }
      measurements.push(argument);
      continue;
    }
    if (values.has(flag)) {
      return invalid(`${flag} is given twice.`);
    }
    if (argument === flag) {
      const next = args[index + 1];
      if (next === undefined) {
        return invalid(describeMissingValue(flag));
      }
      values.set(flag, next);
      index += 1;
    } else {
      values.set(flag, argument.slice(flag.length + 1));
    }
  }
  const gain = readGain(values.get(GAIN_FLAG));
  if (!gain.ok) {
    return invalid(gain.error);
  }
  const tries = readTriesRequest(values.get(TRIES_FLAG), measurements);
  return tries.ok ? { kind: 'run', gainDb: gain.value, tries: tries.value } : invalid(tries.error);
}

function describeMissingValue(flag: string): string {
  return flag === GAIN_FLAG
    ? `${GAIN_FLAG} needs a trial gain after it, a whole number of dB from 0 to ${String(MAX_GAIN_DB)}.`
    : `${TRIES_FLAG} needs a number of tries after it, a whole number from 1 to ${String(MAX_TRIES)}.`;
}

/** The trial gain that --gain gave, 0 when it is not given. */
function readGain(text: string | undefined): Parsed<number> {
  if (text === undefined) {
    return { ok: true, value: 0 };
  }
  const gainDb = WHOLE_NUMBER.test(text) ? Number(text) : Number.NaN;
  return isGainDb(gainDb)
    ? { ok: true, value: gainDb }
    : {
        ok: false,
        error:
          `The trial gain after ${GAIN_FLAG} is a whole number of dB from 0 to ` +
          `${String(MAX_GAIN_DB)}, not "${text}".`,
      };
}

/** The measurement and the number of tries that the arguments name; null for no measurement. */
function readTriesRequest(
  triesText: string | undefined,
  measurements: readonly string[],
): Parsed<TriesRequest | null> {
  const [name, second] = measurements;
  if (name === undefined) {
    return triesText === undefined
      ? { ok: true, value: null }
      : {
          ok: false,
          error: `${TRIES_FLAG} needs a measurement to run in tries: ${MEASUREMENTS.join(', ')}.`,
        };
  }
  if (second !== undefined) {
    return {
      ok: false,
      error:
        name === second
          ? `Only one measurement runs at a time, and "${name}" is given twice.`
          : `Only one measurement runs at a time, not "${name}" and "${second}".`,
    };
  }
  const measurement = MEASUREMENTS.find((known) => known === name);
  if (measurement === undefined) {
    return {
      ok: false,
      error:
        `The measuring command does not take "${name}": its measurements are ` +
        `${MEASUREMENTS.join(', ')}.`,
    };
  }
  if (triesText === undefined) {
    return { ok: true, value: { measurement, count: DEFAULT_TRIES } };
  }
  const count = WHOLE_NUMBER.test(triesText) ? Number(triesText) : Number.NaN;
  return count >= 1 && count <= MAX_TRIES
    ? { ok: true, value: { measurement, count } }
    : {
        ok: false,
        error:
          `The number of tries after ${TRIES_FLAG} is a whole number from 1 to ` +
          `${String(MAX_TRIES)}, not "${triesText}".`,
      };
}

function invalid(error: string): MeasureArguments {
  return { kind: 'invalid', error };
}
