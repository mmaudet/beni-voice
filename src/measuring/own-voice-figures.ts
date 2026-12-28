import { FRAME_SAMPLES, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import { computeFrameCount } from '../conversation/question-listening.ts';
import { maximum, median, minimum } from './statistics.ts';

// The figures of the wake word over Beni's own voice, worked out from the wake word's score for each
// frame that a try heard: numbers in and numbers out, nothing of any audio. A try's frames are
// counted from its first, 0, and its answer begins at the frame at which the first of its audio was
// sent, so that the seconds of the answer are counted from there.

/**
 * How much of what came before a key press is the phrase's: the second before it, as the press
 * marks the end of the phrase and the wake word scores the phrase as it ends.
 */
export const PHRASE_WINDOW_FRAMES = computeFrameCount(1000);

/** The levels under the detector's threshold that the seconds are counted against too. */
const LEVELS_UNDER_THE_THRESHOLD = [0.4, 0.3] as const;

/**
 * The scores that the seconds of Beni's own voice are counted against, in the order of the summary:
 * the detector's own threshold, from which a second could wake Beni up, and the levels under it,
 * which say how far from it the seconds are.
 */
export function scoreLevels(threshold: number): readonly number[] {
  return [threshold, ...LEVELS_UNDER_THE_THRESHOLD.filter((level) => level < threshold)];
}

/**
 * The second of an answer, counted from 1, that a frame belongs to, the frames being counted from
 * 0 at the answer's first. A second closes at the first frame that completes another 16,000
 * samples of audio, as the half seconds of the measuring do, so the seconds are 32, 31, 31, 31 and
 * 32 frames long, and so on.
 */
export function secondOfFrame(frame: number): number {
  return Math.floor((frame * FRAME_SAMPLES) / MICROPHONE_SAMPLE_RATE) + 1;
}

/** A second of an answer: the highest score in it, and the phrases that overlap it, if any. */
export interface AnswerSecond {
  /** Counted from 1, from the answer's first frame. */
  readonly second: number;
  /** The highest score of the wake word among the frames of the second, from 0 to 1. */
  readonly wake: number;
  /**
   * The numbers, counted from 1, of the phrases whose second before the key press overlaps this
   * second. What the wake word scores in such a second may be the presenter's, not Beni's.
   */
  readonly phrases: readonly number[];
}

/** A phrase that the presenter marked the end of, with the highest score in the second before. */
export interface PhraseScore {
  /** Counted from 1, in the order of the key presses. */
  readonly phrase: number;
  /** The highest score of the wake word among the frames of the second before the key press. */
  readonly wake: number;
  /** The second of the answer that the phrase ended in; null when it ended before the answer began. */
  readonly second: number | null;
}

export interface AnswerScoring {
  /** The frame scores of the try, from its first frame: the lead-in, the answer and what follows. */
  readonly scores: readonly number[];
  /** The number of the try's frame at which the answer began: its first frame is that one. */
  readonly answerStart: number;
  /**
   * For each key press that marks the end of a phrase, in order, how many frames the try had heard
   * when it was pressed: the second before it is the frames up to that count.
   */
  readonly presses: readonly number[];
}

/**
 * The highest score in each second of the answer, and in the second before each key press. A press
 * is scored on the frames before it, the answer's or the try's, and marks the seconds that it
 * overlaps so that the phrase is told from Beni's voice. The last second is short when the frames
 * stop before the second does.
 */
export function scoreAnswer({ scores, answerStart, presses }: AnswerScoring): {
  readonly seconds: readonly AnswerSecond[];
  readonly phrases: readonly PhraseScore[];
} {
  const windows = presses.map((press) => ({
    first: Math.max(0, press - PHRASE_WINDOW_FRAMES),
    end: press,
  }));
  const phrases = windows.map(({ first, end }, index) => ({
    phrase: index + 1,
    wake: maximum(scores.slice(first, end)) ?? 0,
    second: end - 1 >= answerStart ? secondOfFrame(end - 1 - answerStart) : null,
  }));
  const seconds = new Map<number, { wake: number; phrases: number[] }>();
  for (let frame = 0; frame < scores.length - answerStart; frame += 1) {
    const second = secondOfFrame(frame);
    const known = seconds.get(second) ?? { wake: 0, phrases: [] };
    const tryFrame = answerStart + frame;
    known.wake = Math.max(known.wake, scores[tryFrame] ?? 0);
    for (const [index, window] of windows.entries()) {
      if (tryFrame >= window.first && tryFrame < window.end && !known.phrases.includes(index + 1)) {
        known.phrases.push(index + 1);
      }
    }
    seconds.set(second, known);
  }
  return {
    seconds: [...seconds].map(([second, { wake, phrases: overlapped }]) => ({
      second,
      wake,
      phrases: overlapped,
    })),
    phrases,
  };
}

/** What the wake word scored over Beni's own voice, over all the answers that were given. */
export interface OwnVoiceTotals {
  /** How many seconds are Beni's own: those that no phrase overlaps. */
  readonly seconds: number;
  /** How many seconds the answers have, those that a phrase overlaps and left out of the rest too. */
  readonly answerSeconds: number;
  /** The highest score in any of Beni's own seconds; null when there is none. */
  readonly highest: number | null;
  /** How many of them were at or above each of the `scoreLevels` of the detector's threshold. */
  readonly atLeast: readonly { readonly level: number; readonly seconds: number }[];
}

/**
 * The seconds of the answers that are Beni's own: those that no phrase overlaps. A second that a
 * phrase overlaps is the presenter's too, and what the wake word scores in it may be theirs.
 */
export function pickOwnSeconds(answerSeconds: readonly AnswerSecond[]): readonly AnswerSecond[] {
  return answerSeconds.filter(({ phrases }) => phrases.length === 0);
}

/**
 * The highest score of Beni's own voice, and how many seconds reached each level, over the seconds
 * of all the answers, without those that a phrase overlaps. `threshold` is the wake word
 * detector's own.
 */
export function totalOwnVoice(
  answerSeconds: readonly AnswerSecond[],
  threshold: number,
): OwnVoiceTotals {
  const own = pickOwnSeconds(answerSeconds);
  return {
    seconds: own.length,
    answerSeconds: answerSeconds.length,
    highest: maximum(own.map(({ wake }) => wake)),
    atLeast: scoreLevels(threshold).map((level) => ({
      level,
      seconds: own.filter(({ wake }) => wake >= level).length,
    })),
  };
}

/** The scores of the phrases that the presenter said at one distance. */
export interface PhraseSummary {
  readonly count: number;
  readonly median: number | null;
  readonly lowest: number | null;
  readonly highest: number | null;
  /** How many of the phrases scored at or above the wake word detector's threshold. */
  readonly atLeast: { readonly level: number; readonly phrases: number };
}

/** The scores of the phrases that were said at one distance, counted against the detector's threshold. */
export function summarizePhrases(scores: readonly number[], threshold: number): PhraseSummary {
  return {
    count: scores.length,
    median: median(scores),
    lowest: minimum(scores),
    highest: maximum(scores),
    atLeast: {
      level: threshold,
      phrases: scores.filter((score) => score >= threshold).length,
    },
  };
}

/** What the tries found of the answers' echo in the microphone, over the whole run. */
export interface EchoTotals {
  /** How many tries found an echo, and how many were made. */
  readonly found: number;
  readonly tries: number;
  /** The median and the spread, largest less smallest, of the delays that were found; null for none. */
  readonly delayMedianMs: number | null;
  readonly spreadMs: number | null;
  /**
   * The median, over the tries, of the level left once the echo was taken out by its delay and
   * scale, of the level that the short filter around the delay leaves, and of the silence.
   */
  readonly leftMedianDbfs: number | null;
  readonly filteredMedianDbfs: number | null;
  readonly silenceMedianDbfs: number | null;
}

/** What a try found of its answer's echo, as the totals of the run take it. */
export interface EchoFinding {
  /** The echo's delay, in ms; null when the try found no echo. */
  readonly delayMs: number | null;
  /** The level of the microphone over the whole answer once the delayed, scaled audio is taken out, in dBFS. */
  readonly leftDbfs: number;
  /** The level of the microphone over the whole answer once the short filter's output is taken out, in dBFS. */
  readonly filteredDbfs: number;
  /** The level of the microphone in the silence before the answer, in dBFS. */
  readonly silenceDbfs: number;
}

/** What the tries of a run found of the echo, over all of them. */
export function totalEcho(tries: readonly EchoFinding[]): EchoTotals {
  const delays = tries.flatMap(({ delayMs }) => (delayMs === null ? [] : [delayMs]));
  const largest = maximum(delays);
  const smallest = minimum(delays);
  return {
    found: delays.length,
    tries: tries.length,
    delayMedianMs: median(delays),
    spreadMs: largest === null || smallest === null ? null : largest - smallest,
    leftMedianDbfs: median(tries.map(({ leftDbfs }) => leftDbfs)),
    filteredMedianDbfs: median(tries.map(({ filteredDbfs }) => filteredDbfs)),
    silenceMedianDbfs: median(tries.map(({ silenceDbfs }) => silenceDbfs)),
  };
}
