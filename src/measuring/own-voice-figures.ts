import { FRAME_SAMPLES, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import { computeFrameCount } from '../conversation/question-listening.ts';
import { median } from './statistics.ts';

// The figures of the wake word over Beni's own voice, worked out from the wake word's score for each
// frame that a try heard: numbers in and numbers out, nothing of any audio. A try's frames are
// counted from its first, 0, and its answer begins at the frame at which the first of its audio was
// sent, so that the seconds of the answer are counted from there.

/**
 * How much of what came before a key press is the phrase's: the second before it, as the press
 * marks the end of the phrase and the wake word scores the phrase as it ends.
 */
export const PHRASE_WINDOW_FRAMES = computeFrameCount(1000);

/**
 * The scores that the seconds of Beni's own voice are counted against, from the product's own
 * threshold of 0.5 down, in the order of the summary. A second that reaches 0.5 is one that could
 * wake Beni up; the lower levels say how far from it the seconds are.
 */
export const SCORE_LEVELS = [0.5, 0.4, 0.3] as const;

/** The score from which a phrase of the presenter is counted as one that woke Beni. */
export const PHRASE_LEVEL = 0.5;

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
    wake: highest(scores.slice(first, end)),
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

function highest(scores: readonly number[]): number {
  return scores.reduce((largest, score) => Math.max(largest, score), 0);
}

/** What the wake word scored over Beni's own voice, over all the answers that were given. */
export interface OwnVoiceTotals {
  /** How many seconds are Beni's own: those that no phrase overlaps. */
  readonly seconds: number;
  /** The highest score in any of them; null when there is none. */
  readonly highest: number | null;
  /** How many of them were at or above each level of `SCORE_LEVELS`. */
  readonly atLeast: readonly { readonly level: number; readonly seconds: number }[];
}

/**
 * The highest score of Beni's own voice, and how many seconds reached each level, over the seconds
 * of all the answers. A second that a phrase overlaps is the presenter's too, and is left out.
 */
export function totalOwnVoice(answerSeconds: readonly AnswerSecond[]): OwnVoiceTotals {
  const own = answerSeconds.filter(({ phrases }) => phrases.length === 0);
  return {
    seconds: own.length,
    highest: own.length === 0 ? null : Math.max(...own.map(({ wake }) => wake)),
    atLeast: SCORE_LEVELS.map((level) => ({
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
  /** How many of the phrases scored at or above `PHRASE_LEVEL`. */
  readonly atLeast: { readonly level: number; readonly phrases: number };
}

export function summarizePhrases(scores: readonly number[]): PhraseSummary {
  return {
    count: scores.length,
    median: median(scores),
    lowest: scores.length === 0 ? null : Math.min(...scores),
    highest: scores.length === 0 ? null : Math.max(...scores),
    atLeast: {
      level: PHRASE_LEVEL,
      phrases: scores.filter((score) => score >= PHRASE_LEVEL).length,
    },
  };
}
