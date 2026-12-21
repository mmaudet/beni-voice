import { isGainDb, MAX_GAIN_DB } from '../audio/gain.ts';

/** What the command prints for --help, and with each refusal of its arguments. */
export const MEASURE_USAGE =
  'Usage: npm run measure -- [--gain <dB>]\n' +
  "  --gain <dB>  a trial gain for the microphone's frames, applied before the detectors read\n" +
  `               them: a whole number of dB from 0 to ${String(MAX_GAIN_DB)} (0 by default)\n` +
  'Prints a line of figures for each half second, until Ctrl-C.';

/** What the arguments of the command ask for, or why they cannot be done. */
export type MeasureArguments =
  | { readonly kind: 'run'; readonly gainDb: number }
  | { readonly kind: 'help' }
  | { readonly kind: 'invalid'; readonly error: string };

const GAIN_FLAG = '--gain';

/** A whole number as it is written without a sign, a fraction, an exponent or a leading zero. */
const WHOLE_NUMBER = /^(0|[1-9]\d*)$/;

/** Reads the arguments that follow `npm run measure --`: the trial gain, as --gain 12 or --gain=12. */
export function parseMeasureArguments(args: readonly string[]): MeasureArguments {
  if (args.some((argument) => argument === '--help' || argument === '-h')) {
    return { kind: 'help' };
  }
  let gainText: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? '';
    if (argument !== GAIN_FLAG && !argument.startsWith(`${GAIN_FLAG}=`)) {
      return invalid(`The measuring command does not take "${argument}".`);
    }
    if (gainText !== null) {
      return invalid(`${GAIN_FLAG} is given twice.`);
    }
    if (argument === GAIN_FLAG) {
      const next = args[index + 1];
      if (next === undefined) {
        return invalid(
          `${GAIN_FLAG} needs a trial gain after it, a whole number of dB from 0 to ` +
            `${String(MAX_GAIN_DB)}.`,
        );
      }
      gainText = next;
      index += 1;
    } else {
      gainText = argument.slice(GAIN_FLAG.length + 1);
    }
  }
  if (gainText === null) {
    return { kind: 'run', gainDb: 0 };
  }
  const gainDb = WHOLE_NUMBER.test(gainText) ? Number(gainText) : Number.NaN;
  if (!isGainDb(gainDb)) {
    return invalid(
      `The trial gain after ${GAIN_FLAG} is a whole number of dB from 0 to ` +
        `${String(MAX_GAIN_DB)}, not "${gainText}".`,
    );
  }
  return { kind: 'run', gainDb };
}

function invalid(error: string): MeasureArguments {
  return { kind: 'invalid', error };
}
