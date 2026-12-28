import type {
  AnswerSecond,
  EchoTotals,
  OwnVoiceTotals,
  PhraseScore,
  PhraseSummary,
} from './own-voice-figures.ts';
import { type FigureKind, writeFigure } from './tries.ts';

// The lines that the wake word over Beni's own voice prints besides the lines of its tries: a line
// for each second of each answer and for each phrase that the presenter said over one, and the lines
// that sum the whole run up. The figures are written as the lines of the tries write theirs, to the
// decimals of their kind (see tries.ts), and read back by the end-to-end tests (e2e/measure-command.ts).

/** The echo's delay, in ms, to the millisecond: the frames that tell it are 20 and 32 ms long. */
export const DELAY: FigureKind = { name: 'delay', unit: 'ms', decimals: 0 };
/** What the echo is scaled by to match the microphone, to the hundredth. */
export const SCALE: FigureKind = { name: 'scale', unit: '', decimals: 2 };
/** The level of what the microphone holds in a second of the answer, in dBFS: the echo is in it. */
export const HEARD: FigureKind = { name: 'heard', unit: 'dBFS', decimals: 1 };
/** The level of what the microphone holds once the delayed, scaled audio that was sent is taken out, in dBFS. */
export const LEFT: FigureKind = { name: 'left', unit: 'dBFS', decimals: 1 };
/**
 * The level of what the microphone holds once the output of a short filter on the audio that was
 * sent, around the echo's delay, is taken out, in dBFS.
 */
export const FILTERED: FigureKind = { name: 'filtered', unit: 'dBFS', decimals: 1 };
/** The level of the microphone in the silence before the answer, in dBFS. */
export const SILENCE: FigureKind = { name: 'silence', unit: 'dBFS', decimals: 1 };
/**
 * The wake word's score, cut and not rounded: a score of 0.499 does not wake Beni, and must not be
 * read as the 0.50 that does.
 */
export const WAKE: FigureKind = { name: 'wake', unit: '', decimals: 2, isTruncated: true };

/** The levels of the microphone that a second of an answer is listed with, in dBFS. */
export interface SecondLevels {
  /** What the microphone heard in the second, Beni's echo and all. */
  readonly heardDbfs: number;
  /** What is left of it once the delayed, scaled audio that was sent is taken out. */
  readonly leftDbfs: number;
  /** What is left of it once the short filter's output on the audio that was sent is taken out. */
  readonly filteredDbfs: number;
  /** What the microphone heard in the silence before the answer, which is the room's. */
  readonly silenceDbfs: number;
}

/**
 * The line of a second of an answer: the highest wake score in it, the level of the microphone, the
 * level of what is left of it once the echo is taken out by the single delay and scale and by the
 * short filter, and its level in silence, each second of the answer in its turn. A second that a
 * phrase of the presenter overlaps says which: the score in it may be the presenter's. `prefix` is
 * the label and the number of the try, as the line of the try begins.
 */
export function formatSecondLine(
  prefix: string,
  { second, wake, phrases }: AnswerSecond,
  { heardDbfs, leftDbfs, filteredDbfs, silenceDbfs }: SecondLevels,
): string {
  const overlapped = phrases.length === 0 ? '' : `  phrase ${phrases.join(',')}`;
  return (
    `${prefix}  second ${String(second)}  wake ${writeFigure(WAKE, wake)}  ` +
    `heard ${writeFigure(HEARD, heardDbfs)}  left ${writeFigure(LEFT, leftDbfs)}  ` +
    `filtered ${writeFigure(FILTERED, filteredDbfs)}  silence ${writeFigure(SILENCE, silenceDbfs)}` +
    overlapped
  );
}

/**
 * The line of a phrase that the presenter said over the answer: the second of the answer that it
 * ended in, or none if it ended before the answer began, and the highest wake score in the second
 * before the key press that marks its end.
 */
export function formatPhraseLine(prefix: string, { phrase, wake, second }: PhraseScore): string {
  return (
    `${prefix}  phrase ${String(phrase)}  at second ${second === null ? 'none' : String(second)}  ` +
    `wake ${writeFigure(WAKE, wake)}`
  );
}

/**
 * The line that sums Beni's own voice up over all the answers: the highest score that the wake word
 * gave any second of it, and how many seconds were at or above each score of the product's
 * threshold and under. The seconds that a phrase of the presenter overlaps are left out of all of
 * it, as the line says, with how many seconds that leaves of how many the answers had.
 */
export function formatOwnVoiceTotal(label: string, totals: OwnVoiceTotals): string {
  const levels = totals.atLeast.map(
    ({ level, seconds }) => `at or above ${String(level)}: ${String(seconds)}`,
  );
  return (
    `${label}  own voice, apart from the seconds that a phrase overlaps  ` +
    `seconds ${String(totals.seconds)} of ${String(totals.answerSeconds)}  ` +
    `highest wake ${writeFigure(WAKE, totals.highest)}  ${levels.join('  ')}`
  );
}

/** The line that sums up the phrases that the presenter said at one distance. */
export function formatPhraseTotal(
  label: string,
  distanceM: number,
  summary: PhraseSummary,
): string {
  return (
    `${label}  phrase at ${String(distanceM)} m  phrases ${String(summary.count)}  ` +
    `median wake ${writeFigure(WAKE, summary.median)}  lowest ${writeFigure(WAKE, summary.lowest)}  ` +
    `highest ${writeFigure(WAKE, summary.highest)}  ` +
    `at or above ${String(summary.atLeast.level)}: ${String(summary.atLeast.phrases)}`
  );
}

/**
 * The line that sums the echo up: how many tries found one, its delay, and the level left of the
 * microphone once it is taken out by the single delay and scale and by the short filter, against
 * the level of the microphone in silence.
 */
export function formatEchoTotal(label: string, totals: EchoTotals): string {
  return (
    `${label}  echo  found in ${String(totals.found)} of ${String(totals.tries)} tries  ` +
    `delay median ${writeFigure(DELAY, totals.delayMedianMs)}  ` +
    `spread ${writeFigure(DELAY, totals.spreadMs)}  ` +
    `left median ${writeFigure(LEFT, totals.leftMedianDbfs)}  ` +
    `filtered median ${writeFigure(FILTERED, totals.filteredMedianDbfs)}  ` +
    `silence median ${writeFigure(SILENCE, totals.silenceMedianDbfs)}`
  );
}
