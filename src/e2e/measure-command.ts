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

/** Reads a figure as a line writes it, which is a number, or `-inf`, `inf` or `nan`. */
function readNumber(text: string): number {
  return Number(text.replace('inf', 'Infinity'));
}

/** Reads a line of figures, or gives null for a line that is no such line. */
export function parseMeasuredLine(line: string): MeasuredLine | null {
  const match = LINE_PATTERN.exec(line);
  if (match === null) {
    return null;
  }
  const [, seconds = '', rms = '', peak = '', voice = '', wake = ''] = match;
  return {
    seconds: Number(seconds),
    rmsDbfs: readNumber(rms),
    peakDbfs: readNumber(peak),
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
/**
 * What the summary says of a figure: its median and its maximum, each a figure in its unit or
 * "none", in the groups `<name>Median` and `<name>Maximum`. The figure is a whole number, which may
 * be negative, unless its measurement says what else it may be.
 */
function describeFigureSummary(name: string, unit: string, figure = '-?\\d+'): string {
  const read = (kind: 'Median' | 'Maximum'): string =>
    `(?:(?<${name}${kind}>${figure})${unit}|none)`;
  return `${name} median ${read('Median')} {2}maximum ${read('Maximum')}`;
}
const CUE_SUMMARY_LINE_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}echoes (?<echoes>\\d+) of (?<tries>\\d+) {2}` +
    describeFigureSummary('echo', ' ms') +
    `(?: {2}(?<hasTake>)${describeFigureSummary('take', ' ms')})?$`,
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

/**
 * The median and the maximum of one figure over the tries that gave it, null for none, as the
 * lines that sum the tries up of the range and of the wake word over Beni's own voice give them.
 */
export interface MedianAndMaximum {
  readonly median: number | null;
  readonly maximum: number | null;
}

/** What the line that sums the tries of the range up gives. */
export interface RangeSummaryLine extends TriesLabel {
  readonly wakeUps: number;
  readonly tries: number;
  readonly noise: MedianAndMaximum;
  readonly rms: MedianAndMaximum;
  readonly peak: MedianAndMaximum;
  readonly voice: MedianAndMaximum;
  readonly wake: MedianAndMaximum;
  readonly gap: MedianAndMaximum;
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

const RANGE_SUMMARY_LINE_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}wake-ups (?<wakeUps>\\d+) of (?<tries>\\d+) {2}` +
    [
      describeFigureSummary('noise', ' dBFS', NUMBER_PATTERN),
      describeFigureSummary('rms', ' dBFS', NUMBER_PATTERN),
      describeFigureSummary('peak', ' dBFS', NUMBER_PATTERN),
      describeFigureSummary('voice', '', NUMBER_PATTERN),
      describeFigureSummary('wake', '', NUMBER_PATTERN),
      describeFigureSummary('gap', ' ms', NUMBER_PATTERN),
    ].join(' {2}') +
    '$',
);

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
  const read = (name: string): MedianAndMaximum => {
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

/** A line of the wake word over Beni's own voice: what every one of them says of how it was measured. */
interface OwnVoiceLineBase extends TriesLabel {
  readonly kind: string;
}

/** The line of a second of an answer. */
export interface OwnVoiceSecondLine extends OwnVoiceLineBase {
  readonly kind: 'second';
  /** The try that the second is of. */
  readonly try: number;
  /** Counted from 1, from the first frame of the answer that went to the robot. */
  readonly second: number;
  readonly wake: number;
  /** The level of the microphone in the second, in dBFS. */
  readonly heardDbfs: number;
  /** The level of the microphone once the delayed, scaled audio that was sent is taken out, in dBFS. */
  readonly leftDbfs: number;
  /** The level of the microphone once the output of the short filter on the audio that was sent is taken out, in dBFS. */
  readonly filteredDbfs: number;
  /** The level of the microphone in the silence before the answer, in dBFS. */
  readonly silenceDbfs: number;
  /** The phrases, counted from 1, that overlap the second; none for a second that is Beni's alone. */
  readonly phrases: readonly number[];
}

/** The line of a phrase that the presenter marked the end of. */
export interface OwnVoicePhraseLine extends OwnVoiceLineBase {
  readonly kind: 'phrase';
  readonly try: number;
  readonly phrase: number;
  /** The second of the answer that it ended in; null for a phrase that ended before the answer. */
  readonly second: number | null;
  readonly wake: number;
}

/** The line of a try: how it ended, and its figures; those of a try that was cut are all null. */
export interface OwnVoiceTryLine extends OwnVoiceLineBase {
  readonly kind: 'try';
  readonly number: number;
  readonly outcome: 'echo' | 'no echo' | 'cut';
  /** In ms, where the audio sent to the robot best matches the microphone; null for no echo. */
  readonly delayMs: number | null;
  readonly scale: number | null;
  readonly leftDbfs: number | null;
  readonly filteredDbfs: number | null;
  readonly silenceDbfs: number | null;
  /** The highest score of Beni's own voice in the try; null when no second of it was Beni's alone. */
  readonly wake: number | null;
}

/** The line that sums the tries of a condition up: the median and the maximum of each figure. */
export interface OwnVoiceSummaryLine extends OwnVoiceLineBase {
  readonly kind: 'summary';
  readonly echoes: number;
  readonly tries: number;
  readonly delay: MedianAndMaximum;
  readonly scale: MedianAndMaximum;
  readonly left: MedianAndMaximum;
  readonly filtered: MedianAndMaximum;
  readonly silence: MedianAndMaximum;
  readonly wake: MedianAndMaximum;
}

/** The line that sums up Beni's own voice over all the answers of the run. */
export interface OwnVoiceTotalLine extends OwnVoiceLineBase {
  readonly kind: 'own voice';
  /** How many seconds are counted: those of the answers that no phrase overlaps. */
  readonly seconds: number;
  /** How many seconds the answers have, the seconds that a phrase overlaps included. */
  readonly answerSeconds: number;
  readonly highest: number | null;
  /** How many seconds were at or above each score, in the order of the line. */
  readonly atLeast: readonly { readonly level: number; readonly seconds: number }[];
}

/** The line that sums up the phrases that the presenter said at one distance. */
export interface OwnVoicePhrasesLine extends OwnVoiceLineBase {
  readonly kind: 'phrases';
  readonly distanceM: number;
  readonly phrases: number;
  readonly median: number | null;
  readonly lowest: number | null;
  readonly highest: number | null;
  /** How many of the phrases scored 0.5 or more. */
  readonly atLeast: number;
}

/** The line that sums up the echo over all the tries of the run. */
export interface OwnVoiceEchoLine extends OwnVoiceLineBase {
  readonly kind: 'echo';
  readonly found: number;
  readonly tries: number;
  readonly delayMedianMs: number | null;
  readonly spreadMs: number | null;
  readonly leftMedianDbfs: number | null;
  readonly filteredMedianDbfs: number | null;
  readonly silenceMedianDbfs: number | null;
}

/** What a line of the wake word over Beni's own voice gives, by what the line is. */
export type OwnVoiceLine =
  | OwnVoiceSecondLine
  | OwnVoicePhraseLine
  | OwnVoiceTryLine
  | OwnVoiceSummaryLine
  | OwnVoiceTotalLine
  | OwnVoicePhrasesLine
  | OwnVoiceEchoLine;

/** A score as the lines write it: cut to two decimals, and `none` where the line has no score to give. */
const SCORE_PATTERN = '\\d\\.\\d\\d';

const OWN_VOICE_SECOND_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}try +(?<try>\\d+) {2}second (?<second>\\d+) {2}wake (?<wake>${SCORE_PATTERN}) ` +
    `{2}heard (?<heard>${NUMBER_PATTERN}) dBFS {2}left (?<left>${NUMBER_PATTERN}) dBFS ` +
    `{2}filtered (?<filtered>${NUMBER_PATTERN}) dBFS ` +
    `{2}silence (?<silence>${NUMBER_PATTERN}) dBFS` +
    '(?: {2}phrase (?<phrases>\\d+(?:,\\d+)*))?$',
);
const OWN_VOICE_PHRASE_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}try +(?<try>\\d+) {2}phrase (?<phrase>\\d+) {2}at second ` +
    `(?:(?<second>\\d+)|none) {2}wake (?<wake>${SCORE_PATTERN})$`,
);
const OWN_VOICE_TRY_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}try +(?<number>\\d+) {2}(?:` +
    `(?<noEcho>no echo {2})?delay (?:(?<delay>\\d+) ms|none) ` +
    `{2}scale (?:(?<scale>${NUMBER_PATTERN})|none) ` +
    `{2}left (?<left>${NUMBER_PATTERN}) dBFS {2}filtered (?<filtered>${NUMBER_PATTERN}) dBFS ` +
    `{2}silence (?<silence>${NUMBER_PATTERN}) dBFS ` +
    `{2}wake (?:(?<wake>${SCORE_PATTERN})|none)|(?<cut>cut))$`,
);
const OWN_VOICE_SUMMARY_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}echoes (?<echoes>\\d+) of (?<tries>\\d+) {2}` +
    [
      describeFigureSummary('delay', ' ms'),
      describeFigureSummary('scale', '', NUMBER_PATTERN),
      describeFigureSummary('left', ' dBFS', NUMBER_PATTERN),
      describeFigureSummary('filtered', ' dBFS', NUMBER_PATTERN),
      describeFigureSummary('silence', ' dBFS', NUMBER_PATTERN),
      describeFigureSummary('wake', '', NUMBER_PATTERN),
    ].join(' {2}') +
    '$',
);
const OWN_VOICE_TOTAL_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}own voice, apart from the seconds that a phrase overlaps ` +
    `{2}seconds (?<seconds>\\d+) of (?<answerSeconds>\\d+) {2}highest wake ` +
    `(?:(?<highest>${SCORE_PATTERN})|none) {2}(?<levels>at or above .+)$`,
);
const OWN_VOICE_PHRASES_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}phrase at (?<distance>\\d+) m {2}phrases (?<phrases>\\d+) ` +
    `{2}median wake (?:(?<median>${SCORE_PATTERN})|none) {2}lowest (?:(?<lowest>${SCORE_PATTERN})|none) ` +
    `{2}highest (?:(?<highest>${SCORE_PATTERN})|none) {2}at or above 0\\.5: (?<atLeast>\\d+)$`,
);
const OWN_VOICE_ECHO_PATTERN = new RegExp(
  `^${LABEL_PATTERN} {2}echo {2}found in (?<found>\\d+) of (?<tries>\\d+) tries ` +
    `{2}delay median (?:(?<delayMedian>\\d+) ms|none) {2}spread (?:(?<spread>\\d+) ms|none) ` +
    `{2}left median (?:(?<left>${NUMBER_PATTERN}) dBFS|none) ` +
    `{2}filtered median (?:(?<filtered>${NUMBER_PATTERN}) dBFS|none) ` +
    `{2}silence median (?:(?<silence>${NUMBER_PATTERN}) dBFS|none)$`,
);

/** A figure of a line, which is none where the line says `none`, and where it has none to say. */
function readFigure(text: string | undefined): number | null {
  return text === undefined ? null : readNumber(text);
}

/**
 * Reads a line of the wake word over Beni's own voice, whatever it is, or gives null for a line
 * that is none of them: the notices to the person, a line of another measurement, a line cut short.
 */
export function parseOwnVoiceLine(line: string): OwnVoiceLine | null {
  const second = OWN_VOICE_SECOND_PATTERN.exec(line)?.groups;
  if (second !== undefined) {
    return {
      kind: 'second',
      ...readLabel(second),
      try: Number(second.try),
      second: Number(second.second),
      wake: Number(second.wake),
      heardDbfs: readNumber(second.heard ?? ''),
      leftDbfs: readNumber(second.left ?? ''),
      filteredDbfs: readNumber(second.filtered ?? ''),
      silenceDbfs: readNumber(second.silence ?? ''),
      phrases: second.phrases === undefined ? [] : second.phrases.split(',').map(Number),
    };
  }
  const phrase = OWN_VOICE_PHRASE_PATTERN.exec(line)?.groups;
  if (phrase !== undefined) {
    return {
      kind: 'phrase',
      ...readLabel(phrase),
      try: Number(phrase.try),
      phrase: Number(phrase.phrase),
      second: readFigure(phrase.second),
      wake: Number(phrase.wake),
    };
  }
  const attempt = OWN_VOICE_TRY_PATTERN.exec(line)?.groups;
  if (attempt !== undefined) {
    const number = Number(attempt.number);
    if (attempt.cut !== undefined) {
      return {
        kind: 'try',
        ...readLabel(attempt),
        number,
        outcome: 'cut',
        delayMs: null,
        scale: null,
        leftDbfs: null,
        filteredDbfs: null,
        silenceDbfs: null,
        wake: null,
      };
    }
    return {
      kind: 'try',
      ...readLabel(attempt),
      number,
      outcome: attempt.noEcho === undefined ? 'echo' : 'no echo',
      delayMs: readFigure(attempt.delay),
      scale: readFigure(attempt.scale),
      leftDbfs: readFigure(attempt.left),
      filteredDbfs: readFigure(attempt.filtered),
      silenceDbfs: readFigure(attempt.silence),
      wake: readFigure(attempt.wake),
    };
  }
  return parseOwnVoiceSummary(line) ?? parseOwnVoiceTotals(line);
}

/** Reads the line that sums the tries of a condition up. */
function parseOwnVoiceSummary(line: string): OwnVoiceSummaryLine | null {
  const groups = OWN_VOICE_SUMMARY_PATTERN.exec(line)?.groups;
  if (groups === undefined) {
    return null;
  }
  const read = (name: string): MedianAndMaximum => ({
    median: readFigure(groups[`${name}Median`]),
    maximum: readFigure(groups[`${name}Maximum`]),
  });
  return {
    kind: 'summary',
    ...readLabel(groups),
    echoes: Number(groups.echoes),
    tries: Number(groups.tries),
    delay: read('delay'),
    scale: read('scale'),
    left: read('left'),
    filtered: read('filtered'),
    silence: read('silence'),
    wake: read('wake'),
  };
}

/** Reads the lines that sum the whole run up: Beni's own voice, the phrases of a distance, the echo. */
function parseOwnVoiceTotals(line: string): OwnVoiceLine | null {
  const own = OWN_VOICE_TOTAL_PATTERN.exec(line)?.groups;
  if (own !== undefined) {
    const atLeast = [...(own.levels ?? '').matchAll(/at or above (\d\.\d+): (\d+)/g)].map(
      ([, level = '', seconds = '']) => ({ level: Number(level), seconds: Number(seconds) }),
    );
    return {
      kind: 'own voice',
      ...readLabel(own),
      seconds: Number(own.seconds),
      answerSeconds: Number(own.answerSeconds),
      highest: readFigure(own.highest),
      atLeast,
    };
  }
  const phrases = OWN_VOICE_PHRASES_PATTERN.exec(line)?.groups;
  if (phrases !== undefined) {
    return {
      kind: 'phrases',
      ...readLabel(phrases),
      distanceM: Number(phrases.distance),
      phrases: Number(phrases.phrases),
      median: readFigure(phrases.median),
      lowest: readFigure(phrases.lowest),
      highest: readFigure(phrases.highest),
      atLeast: Number(phrases.atLeast),
    };
  }
  const echo = OWN_VOICE_ECHO_PATTERN.exec(line)?.groups;
  if (echo !== undefined) {
    return {
      kind: 'echo',
      ...readLabel(echo),
      found: Number(echo.found),
      tries: Number(echo.tries),
      delayMedianMs: readFigure(echo.delayMedian),
      spreadMs: readFigure(echo.spread),
      leftMedianDbfs: readFigure(echo.left),
      filteredMedianDbfs: readFigure(echo.filtered),
      silenceMedianDbfs: readFigure(echo.silence),
    };
  }
  return null;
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
