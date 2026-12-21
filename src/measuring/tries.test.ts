import { describe, expect, it } from 'vitest';

import {
  type FigureKind,
  formatLabel,
  formatSummary,
  formatTry,
  type Label,
  type Listing,
  summarizeTries,
  type TryOutcome,
} from './tries.ts';

const LABEL: Label = {
  measurement: 'end of "Hé Beni"',
  output: 'robot',
  microphone: 'robot',
  gainDb: 0,
};

const TAIL: FigureKind = { name: 'tail', unit: 'ms', decimals: 0 };

/** The lines of ten tries of one figure, with the label above. */
const TEN_TAILS: Listing = { label: LABEL, figures: [TAIL], total: 10 };

function measured(...figures: number[]): TryOutcome {
  return { kind: 'measured', figures };
}

const NO_WAKE_UP: TryOutcome = { kind: 'no-wake-up' };
const CUT: TryOutcome = { kind: 'cut' };

describe('the label that every figure carries', () => {
  it('says what is measured, the output, the microphone and the gain', () => {
    expect(formatLabel(LABEL)).toBe('end of "Hé Beni"  output robot  microphone robot  gain 0 dB');
  });

  it('says the Mac where the Mac is, and the trial gain that is applied', () => {
    expect(
      formatLabel({
        measurement: 'end of "Hé Beni"',
        output: 'mac',
        microphone: 'mac',
        gainDb: 12,
      }),
    ).toBe('end of "Hé Beni"  output mac  microphone mac  gain 12 dB');
  });

  it('tells the robot with the Mac microphone from the robot with its own', () => {
    expect(formatLabel({ ...LABEL, microphone: 'mac' })).toBe(
      'end of "Hé Beni"  output robot  microphone mac  gain 0 dB',
    );
  });
});

describe('the line of a try', () => {
  it('gives the label, the number of the try and its figure with its unit', () => {
    expect(formatTry(TEN_TAILS, 3, measured(96))).toBe(
      'end of "Hé Beni"  output robot  microphone robot  gain 0 dB  try  3  tail 96 ms',
    );
  });

  it('lists a try with no wake-up, and one that was cut, by their number', () => {
    expect(formatTry(TEN_TAILS, 4, NO_WAKE_UP)).toBe(
      'end of "Hé Beni"  output robot  microphone robot  gain 0 dB  try  4  no wake-up',
    );
    expect(formatTry(TEN_TAILS, 5, CUT)).toBe(
      'end of "Hé Beni"  output robot  microphone robot  gain 0 dB  try  5  cut',
    );
  });

  it('pads the number of the try to the width of the last, so that the columns hold', () => {
    const tenth = formatTry(TEN_TAILS, 10, measured(0));
    const first = formatTry(TEN_TAILS, 1, measured(0));
    const ofThree = formatTry({ ...TEN_TAILS, total: 3 }, 1, measured(0));

    expect(tenth).toContain('  try 10  ');
    expect(first).toContain('  try  1  ');
    expect(ofThree).toContain('  try 1  ');
  });

  it('gives each figure of a measurement that has several, in the order of its figures', () => {
    const listing: Listing = {
      label: LABEL,
      figures: [
        { name: 'echo', unit: 'ms', decimals: 0 },
        { name: 'level', unit: 'dBFS', decimals: 1 },
      ],
      total: 10,
    };

    expect(formatTry(listing, 1, measured(-120, -30.14))).toBe(
      'end of "Hé Beni"  output robot  microphone robot  gain 0 dB  try  1  echo -120 ms  level -30.1 dBFS',
    );
  });

  it('refuses a try whose figures are not those of the measurement, which only a bug can give', () => {
    expect(() => formatTry(TEN_TAILS, 1, measured(96, 32))).toThrow(
      'a try of this measurement gives 1 figure, not 2',
    );
  });
});

describe('the tries that are summed up', () => {
  it('count the wake-ups out of the tries, and leave out a cut try, which is neither', () => {
    const summary = summarizeTries(
      [TAIL],
      [measured(96), NO_WAKE_UP, CUT, measured(32), measured(64), CUT],
    );

    expect(summary.tries).toBe(4);
    expect(summary.wakeUps).toBe(3);
  });

  it('take the median and the maximum of the figures of the tries that woke', () => {
    const summary = summarizeTries(
      [TAIL],
      [measured(352), NO_WAKE_UP, measured(0), CUT, measured(96), measured(32), measured(128)],
    );

    // Five figures, 0 32 96 128 352: the median is the middle one.
    expect(summary.figures).toEqual([{ median: 96, maximum: 352 }]);
  });

  it('take the mean of the two in the middle for an even count of figures', () => {
    const summary = summarizeTries(
      [TAIL],
      [measured(32), measured(96), NO_WAKE_UP, measured(160), measured(64)],
    );

    // Four figures, 32 64 96 160: the mean of 64 and 96.
    expect(summary.figures).toEqual([{ median: 80, maximum: 160 }]);
  });

  it('keep the median and the maximum of each figure apart', () => {
    const summary = summarizeTries(
      [TAIL, { name: 'take', unit: 'ms', decimals: 0 }],
      [measured(32, 100), measured(96, 40), measured(64, 70)],
    );

    expect(summary.figures).toEqual([
      { median: 64, maximum: 96 },
      { median: 70, maximum: 100 },
    ]);
  });

  it('have no median and no maximum when no try woke', () => {
    const summary = summarizeTries([TAIL], [NO_WAKE_UP, NO_WAKE_UP, CUT]);

    expect(summary.tries).toBe(2);
    expect(summary.wakeUps).toBe(0);
    expect(summary.figures).toEqual([{ median: null, maximum: null }]);
  });
});

describe('the line that sums the tries up', () => {
  it('gives the label, the wake-ups out of the tries, and the median and the maximum with their unit', () => {
    const line = formatSummary(TEN_TAILS, {
      tries: 10,
      wakeUps: 9,
      figures: [{ median: 96, maximum: 352 }],
    });

    expect(line).toBe(
      'end of "Hé Beni"  output robot  microphone robot  gain 0 dB  wake-ups 9 of 10  tail median 96 ms  maximum 352 ms',
    );
  });

  it('says none, with no unit, for the median and the maximum of no wake-up', () => {
    const line = formatSummary(TEN_TAILS, {
      tries: 10,
      wakeUps: 0,
      figures: [{ median: null, maximum: null }],
    });

    expect(line).toBe(
      'end of "Hé Beni"  output robot  microphone robot  gain 0 dB  wake-ups 0 of 10  tail median none  maximum none',
    );
  });

  it('gives the figures of each kind in turn, to the decimals of the kind', () => {
    const listing: Listing = {
      label: LABEL,
      figures: [
        { name: 'echo', unit: 'ms', decimals: 0 },
        { name: 'level', unit: 'dBFS', decimals: 1 },
      ],
      total: 10,
    };

    const line = formatSummary(listing, {
      tries: 10,
      wakeUps: 10,
      figures: [
        { median: 80, maximum: 160 },
        { median: -30.14, maximum: -12 },
      ],
    });

    expect(line).toBe(
      'end of "Hé Beni"  output robot  microphone robot  gain 0 dB  wake-ups 10 of 10  echo median 80 ms  maximum 160 ms  level median -30.1 dBFS  maximum -12.0 dBFS',
    );
  });
});
