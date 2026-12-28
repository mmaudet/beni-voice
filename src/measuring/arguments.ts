import { isGainDb, MAX_GAIN_DB } from '../audio/gain.ts';
import {
  type ConditionKind,
  findConditionKind,
  MEASUREMENTS,
  type MeasurementName,
} from './measurements.ts';
import {
  OWN_VOICE_CONDITION_NAMES,
  type OwnVoiceCondition,
  parseOwnVoiceCondition,
} from './own-voice-condition.ts';
import {
  parseRangeCondition,
  RANGE_CONDITION_NAMES,
  type RangeCondition,
} from './range-condition.ts';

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
  range: [
    'how well "Hé Beni, quelle heure est-il ?" is heard from a distance, through the robot\'s',
    'microphone only: the noise, the level of the voice, the wake score and the gap before the',
    'rest of the sentence, and the largest gain that keeps the 1 m voice under full scale',
  ],
  'own-voice': [
    "how well the wake word hears Beni's own voice, through the robot's microphone only: Beni",
    'says its long answers through the robot, and for each second the highest wake score, the',
    'echo\'s delay and the level left once the echo is taken out; with "Hé Beni" said over the',
    'answer, you press Enter as each phrase ends, for the score of the phrase',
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
  'Usage: npm run measure -- [<measurement> [<condition>...]] [--tries <n>] [--gain <dB>]\n' +
  '  <measurement>  a measurement to run in tries, which Enter starts a try of and Space cuts:\n' +
  describeMeasurements() +
  '                 With none, it prints a line of figures for each half second, until Ctrl-C.\n' +
  '  <condition>    where the range and own-voice are run, one or more, in the order to measure them.\n' +
  "                 The range's: how far the presenter stands from the robot and the robot's\n" +
  `                 posture, which the command neither sets nor reads: ${RANGE_CONDITION_NAMES.join(', ')}\n` +
  '                 Own-voice\'s: nobody speaks while Beni answers, or you say "Hé Beni" over\n' +
  `                 its answer 1 m or 3 m from the robot: ${OWN_VOICE_CONDITION_NAMES.join(', ')}\n` +
  '  --tries <n>    how many tries the measurement is run in, and at each condition for the range\n' +
  '                 and own-voice: a whole number from 1 to ' +
  `${String(MAX_TRIES)} (${String(DEFAULT_TRIES)} by default)\n` +
  "  --gain <dB>    a trial gain for the microphone's frames, applied before the detectors read\n" +
  `                 them: a whole number of dB from 0 to ${String(MAX_GAIN_DB)} (0 by default)\n` +
  'In tries, Enter starts a try and the figure of each is printed as it ends. Space cuts the try\n' +
  'under way, which is listed and does not count. Ctrl-C stops.';

/** The measurement that the command runs in tries, and how many tries it is run in. */
export interface TriesRequest {
  readonly measurement: MeasurementName;
  /** How many tries it is run in: for the range and own-voice, at each of its conditions. */
  readonly count: number;
  /**
   * For the range, the conditions that it is run at, in the order named; the others have none.
   */
  readonly conditions?: readonly RangeCondition[];
  /**
   * For the wake word over Beni's own voice, the conditions that it is run at, in the order named;
   * the others have none.
   */
  readonly ownVoiceConditions?: readonly OwnVoiceCondition[];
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
 * Reads the arguments that follow `npm run measure --`: the measurement to run in tries, with the
 * conditions that it is run at if it takes any, and --tries and --gain with their value, as
 * --gain 12 or --gain=12, in any order.
 */
export function parseMeasureArguments(args: readonly string[]): MeasureArguments {
  if (args.some((argument) => argument === '--help' || argument === '-h')) {
    return { kind: 'help' };
  }
  const values = new Map<string, string>();
  const names: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? '';
    const flag = FLAGS.find((name) => argument === name || argument.startsWith(`${name}=`));
    if (flag === undefined) {
      if (argument.startsWith('-')) {
        return invalid(`The measuring command does not take "${argument}".`);
      }
      names.push(argument);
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
  const tries = readTriesRequest(values.get(TRIES_FLAG), names);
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

/**
 * The measurement, its conditions and the number of tries that the arguments name; null for no
 * measurement. `names` are the arguments that are no flag: the measurement, then its conditions.
 */
function readTriesRequest(
  triesText: string | undefined,
  names: readonly string[],
): Parsed<TriesRequest | null> {
  const [name, ...others] = names;
  if (name === undefined) {
    return triesText === undefined
      ? { ok: true, value: null }
      : {
          ok: false,
          error: `${TRIES_FLAG} needs a measurement to run in tries: ${MEASUREMENTS.join(', ')}.`,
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
  const kind = findConditionKind(measurement);
  const conditions =
    kind === null ? readNoConditions(name, others) : VOCABULARIES[kind].read(others);
  const count = readCount(triesText);
  if (!conditions.ok) {
    return conditions;
  }
  return count.ok
    ? { ok: true, value: { measurement, count: count.value, ...conditions.value } }
    : count;
}

/** The number of tries that --tries gave, 10 when it is not given. */
function readCount(text: string | undefined): Parsed<number> {
  if (text === undefined) {
    return { ok: true, value: DEFAULT_TRIES };
  }
  const count = WHOLE_NUMBER.test(text) ? Number(text) : Number.NaN;
  return count >= 1 && count <= MAX_TRIES
    ? { ok: true, value: count }
    : {
        ok: false,
        error:
          `The number of tries after ${TRIES_FLAG} is a whole number from 1 to ` +
          `${String(MAX_TRIES)}, not "${text}".`,
      };
}

/** The fields of a request that hold the conditions that its measurement is run at. */
type RequestedConditions = Pick<TriesRequest, 'conditions' | 'ownVoiceConditions'>;

/**
 * What the arguments need to read one kind of the conditions that follow a measurement, and to say
 * what is wrong with them: the range's, and those of the wake word over Beni's own voice. It is a
 * kind of conditions as the command takes their names, which `ConditionKind` (measurements.ts)
 * tells the measurements by.
 */
interface ConditionVocabulary {
  /** How a sentence begins with the measurement, as `The range`. */
  readonly subject: string;
  /** How a sentence refers to the measurement after its first words, as `the range`. */
  readonly object: string;
  /** Every condition, by the name that the command takes it by. */
  readonly names: readonly string[];
  /** Whether a name is one of the conditions. */
  readonly knows: (name: string) => boolean;
  /**
   * The conditions that follow a measurement that is run at them, in order, as the field of the
   * request that holds them: one at least, and each once.
   */
  readonly read: (names: readonly string[]) => Parsed<RequestedConditions>;
}

interface ConditionVocabularyOptions<Condition> {
  readonly subject: string;
  readonly object: string;
  readonly names: readonly string[];
  /** The condition that a name stands for; null for a name that is none. */
  readonly parse: (name: string) => Condition | null;
  /** Puts the conditions that were read in the field of the request that holds them. */
  readonly place: (conditions: readonly Condition[]) => RequestedConditions;
}

function makeVocabulary<Condition>({
  subject,
  object,
  names: known,
  parse,
  place,
}: ConditionVocabularyOptions<Condition>): ConditionVocabulary {
  return {
    subject,
    object,
    names: known,
    knows: (name) => parse(name) !== null,
    read: (names) => {
      if (names.length === 0) {
        return {
          ok: false,
          error:
            `${subject} is run at the conditions that you name after it, in the order to measure ` +
            `them: ${known.join(', ')}.`,
        };
      }
      const conditions: Condition[] = [];
      const given = new Set<string>();
      for (const name of names) {
        const condition = parse(name);
        if (condition === null) {
          return {
            ok: false,
            error: `"${name}" is no condition of ${object}: its conditions are ${known.join(', ')}.`,
          };
        }
        if (given.has(name)) {
          return {
            ok: false,
            error: `${subject} is run once at each condition, and "${name}" is given twice.`,
          };
        }
        given.add(name);
        conditions.push(condition);
      }
      return { ok: true, value: place(conditions) };
    },
  };
}

const VOCABULARIES: Readonly<Record<ConditionKind, ConditionVocabulary>> = {
  range: makeVocabulary<RangeCondition>({
    subject: 'The range',
    object: 'the range',
    names: RANGE_CONDITION_NAMES,
    parse: parseRangeCondition,
    place: (conditions) => ({ conditions }),
  }),
  'own-voice': makeVocabulary<OwnVoiceCondition>({
    subject: 'The own-voice measurement',
    object: 'own-voice',
    names: OWN_VOICE_CONDITION_NAMES,
    parse: parseOwnVoiceCondition,
    place: (ownVoiceConditions) => ({ ownVoiceConditions }),
  }),
};

/** What follows a measurement that is run at no condition: nothing, as only one runs at a time. */
function readNoConditions(name: string, others: readonly string[]): Parsed<RequestedConditions> {
  const [second] = others;
  if (second === undefined) {
    return { ok: true, value: {} };
  }
  const vocabulary = Object.values(VOCABULARIES).find(({ knows }) => knows(second));
  if (vocabulary !== undefined) {
    return {
      ok: false,
      error: `"${second}" is a condition of ${vocabulary.object}, and "${name}" is run at none.`,
    };
  }
  return {
    ok: false,
    error:
      name === second
        ? `Only one measurement runs at a time, and "${name}" is given twice.`
        : `Only one measurement runs at a time, not "${name}" and "${second}".`,
  };
}

function invalid(error: string): MeasureArguments {
  return { kind: 'invalid', error };
}
