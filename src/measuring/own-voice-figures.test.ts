import { describe, expect, it } from 'vitest';

import {
  PHRASE_WINDOW_FRAMES,
  scoreAnswer,
  scoreLevels,
  secondOfFrame,
  summarizePhrases,
  totalEcho,
  totalOwnVoice,
} from './own-voice-figures.ts';

/** The score from which the wake word detector wakes Beni, as its meter tells it. */
const THRESHOLD = 0.5;

/** Scores for `count` frames, all 0, with the ones that the test names set at their frame. */
function makeScores(count: number, set: Readonly<Record<number, number>> = {}): number[] {
  return Array.from({ length: count }, (_, frame) => set[frame] ?? 0);
}

describe('the second of an answer that a frame belongs to', () => {
  // A frame is 512 samples, so a second of 16,000 samples closes at the first frame that completes
  // them: the 32nd (32 x 512 = 16,384 >= 16,000), then the 63rd (32,256 >= 32,000), the 94th
  // (48,128 >= 48,000), the 125th (64,000 >= 64,000), the 157th (80,384 >= 80,000).
  it.each([
    { frame: 0, second: 1 },
    { frame: 31, second: 1 },
    { frame: 32, second: 2 },
    { frame: 62, second: 2 },
    { frame: 63, second: 3 },
    { frame: 93, second: 3 },
    { frame: 94, second: 4 },
    { frame: 124, second: 4 },
    { frame: 125, second: 5 },
    { frame: 156, second: 5 },
    { frame: 157, second: 6 },
  ])('is $second for the frame $frame, counted from 0', ({ frame, second }) => {
    expect(secondOfFrame(frame)).toBe(second);
  });
});

describe('the scores of an answer', () => {
  it('are the highest of each second, counted from the frame at which the answer began', () => {
    // The answer begins at frame 32 of the try, after a second of lead-in. A score of 0.9 in the
    // lead-in is no part of the answer. The answer's frame 8 (the try's 40) scores 0.12, in its
    // second 1, and its frame 35 (the try's 67) scores 0.45, in its second 2. Its 94 frames end
    // with the third second, which scores 0.
    const scores = makeScores(32 + 94, { 10: 0.9, 40: 0.12, 67: 0.45 });

    const { seconds, phrases } = scoreAnswer({ scores, answerStart: 32, presses: [] });

    expect(seconds).toEqual([
      { second: 1, wake: 0.12, phrases: [] },
      { second: 2, wake: 0.45, phrases: [] },
      { second: 3, wake: 0, phrases: [] },
    ]);
    expect(phrases).toEqual([]);
  });

  it('end with a second that is short when the frames stop before the second does', () => {
    // 100 frames of answer: three seconds of 32, 31 and 31 frames, and a fourth of 6 frames.
    const scores = makeScores(100, { 99: 0.33 });

    const { seconds } = scoreAnswer({ scores, answerStart: 0, presses: [] });

    expect(seconds.map(({ second }) => second)).toEqual([1, 2, 3, 4]);
    expect(seconds[3]?.wake).toBe(0.33);
  });

  it('are none for an answer that has not begun', () => {
    const { seconds } = scoreAnswer({ scores: makeScores(20), answerStart: 20, presses: [] });

    expect(seconds).toEqual([]);
  });

  it('give the phrase its highest score in the second before the key press', () => {
    // The press comes when the try has heard 72 frames, so the second before it is the frames 40
    // to 71. The highest score there is 0.8, at frame 60. A score of 0.95 at frame 39, just before
    // that second, and one of 0.9 at frame 72, just after it, belong to neither.
    const scores = makeScores(126, { 39: 0.95, 60: 0.8, 72: 0.9 });

    const { phrases } = scoreAnswer({ scores, answerStart: 32, presses: [72] });

    expect(PHRASE_WINDOW_FRAMES).toBe(32);
    expect(phrases).toEqual([{ phrase: 1, wake: 0.8, second: 2 }]);
  });

  it("mark the seconds that a phrase overlaps, which are no part of Beni's own voice", () => {
    // The second before the press at 72 is the try's frames 40 to 71: the answer's frames 8 to 39,
    // which are its second 1 (up to 31) and its second 2 (from 32). The third second is clear. The
    // scores are those of the seconds' own frames: 0.8 at the try's frame 60, in the answer's
    // second 1, 0.6 at 70, in its second 2, and 0.2 at 100, in its second 3.
    const scores = makeScores(126, { 60: 0.8, 70: 0.6, 100: 0.2 });

    const { seconds } = scoreAnswer({ scores, answerStart: 32, presses: [72] });

    expect(seconds).toEqual([
      { second: 1, wake: 0.8, phrases: [1] },
      { second: 2, wake: 0.6, phrases: [1] },
      { second: 3, wake: 0.2, phrases: [] },
    ]);
  });

  it('number the phrases in the order of the key presses, and say which second overlaps which', () => {
    // A press at 50 (the try's frames 18 to 49: the end of the lead-in, and the answer's frames 0 to
    // 17, in its second 1) and one at 120 (the try's frames 88 to 119: the answer's 56 to 87, in its
    // seconds 2 and 3).
    const scores = makeScores(126, { 30: 0.4, 100: 0.6 });

    const { seconds, phrases } = scoreAnswer({ scores, answerStart: 32, presses: [50, 120] });

    expect(phrases).toEqual([
      { phrase: 1, wake: 0.4, second: 1 },
      { phrase: 2, wake: 0.6, second: 3 },
    ]);
    expect(seconds.map(({ phrases: overlapped }) => overlapped)).toEqual([[1], [2], [2]]);
  });

  it('give a phrase pressed before the answer began its score in the try, and no second', () => {
    // The press at 20 has heard 20 frames: its second is the frames 0 to 19, all of the lead-in.
    const scores = makeScores(126, { 15: 0.7 });

    const { phrases, seconds } = scoreAnswer({ scores, answerStart: 32, presses: [20] });

    expect(phrases).toEqual([{ phrase: 1, wake: 0.7, second: null }]);
    expect(seconds.map(({ phrases: overlapped }) => overlapped)).toEqual([[], [], []]);
  });

  it('give a phrase pressed with no frame heard a score of 0', () => {
    const { phrases } = scoreAnswer({ scores: makeScores(64), answerStart: 0, presses: [0] });

    expect(phrases).toEqual([{ phrase: 1, wake: 0, second: null }]);
  });
});

describe("Beni's own voice over the answers", () => {
  it('is the highest score of the seconds that no phrase overlaps, and how many reach each level', () => {
    // Seconds of 0.12, 0.45, 0.31, 0.5 and 0.29, and one of 0.8 that a phrase overlaps, which is the
    // presenter's and is left out: the highest is 0.5; of the 5 seconds, 1 reaches 0.5 (the 0.5
    // itself counts), 2 reach 0.4 (0.45 and 0.5) and 3 reach 0.3 (0.45, 0.31 and 0.5). Of the 6
    // seconds of the answers, 5 are Beni's own.
    const seconds = [
      { second: 1, wake: 0.12, phrases: [] },
      { second: 2, wake: 0.45, phrases: [] },
      { second: 3, wake: 0.31, phrases: [] },
      { second: 4, wake: 0.8, phrases: [1] },
      { second: 5, wake: 0.5, phrases: [] },
      { second: 6, wake: 0.29, phrases: [] },
    ];

    expect(totalOwnVoice(seconds, THRESHOLD)).toEqual({
      seconds: 5,
      answerSeconds: 6,
      highest: 0.5,
      atLeast: [
        { level: 0.5, seconds: 1 },
        { level: 0.4, seconds: 2 },
        { level: 0.3, seconds: 3 },
      ],
    });
  });

  it('is no highest score when no second is left', () => {
    expect(totalOwnVoice([{ second: 1, wake: 0.8, phrases: [1] }], THRESHOLD)).toEqual({
      seconds: 0,
      answerSeconds: 1,
      highest: null,
      atLeast: [
        { level: 0.5, seconds: 0 },
        { level: 0.4, seconds: 0 },
        { level: 0.3, seconds: 0 },
      ],
    });
  });

  it("is counted from the detector's own threshold, whatever it is", () => {
    // The same seconds against a detector that wakes from 0.45: the threshold comes first, and of
    // the levels under it, 0.4 and 0.3, they stay. The 0.45 second reaches the threshold now, the
    // 0.5 one too, and the 0.31 one reaches only 0.3.
    const seconds = [
      { second: 1, wake: 0.45, phrases: [] },
      { second: 2, wake: 0.31, phrases: [] },
      { second: 3, wake: 0.5, phrases: [] },
    ];

    expect(totalOwnVoice(seconds, 0.45).atLeast).toEqual([
      { level: 0.45, seconds: 2 },
      { level: 0.4, seconds: 2 },
      { level: 0.3, seconds: 3 },
    ]);
  });
});

describe("the levels that the seconds are counted against, from the detector's threshold down", () => {
  it.each([
    { threshold: 0.5, levels: [0.5, 0.4, 0.3] },
    { threshold: 0.6, levels: [0.6, 0.4, 0.3] },
    // A level that is not under the threshold is no level under it.
    { threshold: 0.4, levels: [0.4, 0.3] },
    { threshold: 0.35, levels: [0.35, 0.3] },
    { threshold: 0.3, levels: [0.3] },
  ])('are $levels for a threshold of $threshold', ({ threshold, levels }) => {
    expect(scoreLevels(threshold)).toEqual(levels);
  });
});

describe('the scores of the phrase at a distance', () => {
  it('are counted, with their median, lowest and highest, and how many reach 0.5', () => {
    // 0.1, 0.5, 0.7 and 0.9: the median is the mean of the two in the middle, 0.6, and three of the
    // four are 0.5 or more.
    const summary = summarizePhrases([0.9, 0.5, 0.7, 0.1], THRESHOLD);

    expect(summary.count).toBe(4);
    expect(summary.median).toBeCloseTo(0.6, 12);
    expect(summary.lowest).toBe(0.1);
    expect(summary.highest).toBe(0.9);
    expect(summary.atLeast).toEqual({ level: 0.5, phrases: 3 });
  });

  it('are none for no phrase', () => {
    expect(summarizePhrases([], THRESHOLD)).toEqual({
      count: 0,
      median: null,
      lowest: null,
      highest: null,
      atLeast: { level: 0.5, phrases: 0 },
    });
  });

  it("are counted against the detector's own threshold", () => {
    // The same four scores against a detector that wakes from 0.8: only the 0.9 reaches it.
    expect(summarizePhrases([0.9, 0.5, 0.7, 0.1], 0.8).atLeast).toEqual({
      level: 0.8,
      phrases: 1,
    });
  });
});

describe('the echo, over all the tries of a run', () => {
  it('counts the tries that found one, with the median and the spread of the delays and the median levels', () => {
    // Three of the four tries found an echo, at 354, 354 and 370 ms: the median is 354 and the
    // spread 370 - 354 = 16. The levels left of the four, in dBFS, are -60, -25.6, -25.5 and -25.4,
    // whose median is the mean of the two in the middle, -25.55; those that the filter left are
    // -60, -40.3, -40.2 and -40.1, whose median is -40.25; the silences' is -61.9.
    const totals = totalEcho([
      { delayMs: 354, leftDbfs: -25.5, filteredDbfs: -40.2, silenceDbfs: -61.9 },
      { delayMs: 354, leftDbfs: -25.4, filteredDbfs: -40.1, silenceDbfs: -62 },
      { delayMs: null, leftDbfs: -60, filteredDbfs: -60, silenceDbfs: -61.8 },
      { delayMs: 370, leftDbfs: -25.6, filteredDbfs: -40.3, silenceDbfs: -61.9 },
    ]);

    expect(totals.found).toBe(3);
    expect(totals.tries).toBe(4);
    expect(totals.delayMedianMs).toBe(354);
    expect(totals.spreadMs).toBe(16);
    expect(totals.leftMedianDbfs).toBeCloseTo(-25.55, 9);
    expect(totals.filteredMedianDbfs).toBeCloseTo(-40.25, 9);
    expect(totals.silenceMedianDbfs).toBeCloseTo(-61.9, 9);
  });

  it('has no delay when no try found an echo, and its levels all the same', () => {
    expect(
      totalEcho([{ delayMs: null, leftDbfs: -42.7, filteredDbfs: -42.7, silenceDbfs: -61.9 }]),
    ).toEqual({
      found: 0,
      tries: 1,
      delayMedianMs: null,
      spreadMs: null,
      leftMedianDbfs: -42.7,
      filteredMedianDbfs: -42.7,
      silenceMedianDbfs: -61.9,
    });
  });

  it('has nothing for no try', () => {
    expect(totalEcho([])).toEqual({
      found: 0,
      tries: 0,
      delayMedianMs: null,
      spreadMs: null,
      leftMedianDbfs: null,
      filteredMedianDbfs: null,
      silenceMedianDbfs: null,
    });
  });
});
