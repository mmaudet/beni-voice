import { describe, expect, it } from 'vitest';

import {
  formatEchoTotal,
  formatOwnVoiceTotal,
  formatPhraseLine,
  formatPhraseTotal,
  formatSecondLine,
} from './own-voice-lines.ts';

const PREFIX = 'own voice, nobody speaking  output robot  microphone robot  gain 0 dB  try  3';
const SERIES = "wake word over Beni's own voice  output robot  microphone robot  gain 0 dB";

describe("the line of a second of Beni's answer", () => {
  const levels = {
    heardDbfs: -21.24,
    leftDbfs: -50.26,
    filteredDbfs: -52.04,
    silenceDbfs: -56.3,
  };

  it('gives the highest wake score, the level of the microphone, what is left of it once the echo is out by the single scale and by the filter, and its level in silence', () => {
    expect(formatSecondLine(PREFIX, { second: 12, wake: 0.45, phrases: [] }, levels)).toBe(
      `${PREFIX}  second 12  wake 0.45  heard -21.2 dBFS  left -50.3 dBFS  filtered -52.0 dBFS  silence -56.3 dBFS`,
    );
  });

  it('cuts the score and does not round it, so that 0.499 does not read as the 0.5 that wakes Beni', () => {
    expect(formatSecondLine(PREFIX, { second: 1, wake: 0.499, phrases: [] }, levels)).toContain(
      '  wake 0.49  ',
    );
    expect(formatSecondLine(PREFIX, { second: 1, wake: 0.5, phrases: [] }, levels)).toContain(
      '  wake 0.50  ',
    );
  });

  it('names the phrases that the second overlaps, which the presenter may have scored in it', () => {
    expect(formatSecondLine(PREFIX, { second: 4, wake: 0.8, phrases: [1, 2] }, levels)).toBe(
      `${PREFIX}  second 4  wake 0.80  heard -21.2 dBFS  left -50.3 dBFS  filtered -52.0 dBFS  silence -56.3 dBFS  phrase 1,2`,
    );
  });

  it('gives minus infinity for a second with no sound in it', () => {
    const mute = {
      heardDbfs: Number.NEGATIVE_INFINITY,
      leftDbfs: Number.NEGATIVE_INFINITY,
      filteredDbfs: Number.NEGATIVE_INFINITY,
      silenceDbfs: -56.3,
    };

    expect(formatSecondLine(PREFIX, { second: 1, wake: 0, phrases: [] }, mute)).toBe(
      `${PREFIX}  second 1  wake 0.00  heard -inf dBFS  left -inf dBFS  filtered -inf dBFS  silence -56.3 dBFS`,
    );
  });
});

describe('the line of a phrase that the presenter said over the answer', () => {
  it('gives the second of the answer that it ended in, and its score', () => {
    expect(formatPhraseLine(PREFIX, { phrase: 2, wake: 0.8123, second: 5 })).toBe(
      `${PREFIX}  phrase 2  at second 5  wake 0.81`,
    );
  });

  it('says none for a phrase that ended before the answer began', () => {
    expect(formatPhraseLine(PREFIX, { phrase: 1, wake: 0, second: null })).toBe(
      `${PREFIX}  phrase 1  at second none  wake 0.00`,
    );
  });
});

describe("the lines that sum up the run over Beni's own voice", () => {
  it('give the highest score of its own voice, and how many seconds were at or above each level, of those that no phrase overlaps', () => {
    expect(
      formatOwnVoiceTotal(SERIES, {
        seconds: 86,
        answerSeconds: 90,
        highest: 0.4567,
        atLeast: [
          { level: 0.5, seconds: 0 },
          { level: 0.4, seconds: 1 },
          { level: 0.3, seconds: 3 },
        ],
      }),
    ).toBe(
      `${SERIES}  own voice, apart from the seconds that a phrase overlaps  seconds 86 of 90  highest wake 0.45  at or above 0.5: 0  at or above 0.4: 1  at or above 0.3: 3`,
    );
  });

  it('say none for the highest score of no second', () => {
    expect(
      formatOwnVoiceTotal(SERIES, {
        seconds: 0,
        answerSeconds: 4,
        highest: null,
        atLeast: [
          { level: 0.5, seconds: 0 },
          { level: 0.4, seconds: 0 },
          { level: 0.3, seconds: 0 },
        ],
      }),
    ).toContain('seconds 0 of 4  highest wake none  at or above 0.5: 0');
  });

  it('give the phrases of a distance: their median, the lowest and the highest, and those at or above 0.5', () => {
    expect(
      formatPhraseTotal(SERIES, 3, {
        count: 10,
        median: 0.62,
        lowest: 0.1,
        highest: 0.97,
        atLeast: { level: 0.5, phrases: 7 },
      }),
    ).toBe(
      `${SERIES}  phrase at 3 m  phrases 10  median wake 0.62  lowest 0.10  highest 0.97  at or above 0.5: 7`,
    );
  });

  it('say none for the scores of no phrase', () => {
    expect(
      formatPhraseTotal(SERIES, 1, {
        count: 0,
        median: null,
        lowest: null,
        highest: null,
        atLeast: { level: 0.5, phrases: 0 },
      }),
    ).toBe(
      `${SERIES}  phrase at 1 m  phrases 0  median wake none  lowest none  highest none  at or above 0.5: 0`,
    );
  });

  it("give the echo's delay, median and spread, and the levels left by the single scale and by the filter against the level in silence", () => {
    expect(
      formatEchoTotal(SERIES, {
        found: 19,
        tries: 20,
        delayMedianMs: 361.4,
        spreadMs: 14.2,
        leftMedianDbfs: -63.04,
        filteredMedianDbfs: -64.26,
        silenceMedianDbfs: -63.5,
      }),
    ).toBe(
      `${SERIES}  echo  found in 19 of 20 tries  delay median 361 ms  spread 14 ms  left median -63.0 dBFS  filtered median -64.3 dBFS  silence median -63.5 dBFS`,
    );
  });

  it('say none for the delay of no echo, and give the level of what was heard all the same', () => {
    expect(
      formatEchoTotal(SERIES, {
        found: 0,
        tries: 2,
        delayMedianMs: null,
        spreadMs: null,
        leftMedianDbfs: -50.3,
        filteredMedianDbfs: -50.3,
        silenceMedianDbfs: -56.3,
      }),
    ).toBe(
      `${SERIES}  echo  found in 0 of 2 tries  delay median none  spread none  left median -50.3 dBFS  filtered median -50.3 dBFS  silence median -56.3 dBFS`,
    );
  });
});
