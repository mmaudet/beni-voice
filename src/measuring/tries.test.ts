import { describe, expect, it } from 'vitest';

import {
  type FigureKind,
  formatLabel,
  formatSummary,
  formatTry,
  type Label,
  type Listing,
  printedFigure,
  summarizeTries,
  type TryOutcome,
  type TryWords,
} from './tries.ts';

const LABEL: Label = {
  measurement: 'end of "Hé Beni"',
  output: 'robot',
  microphone: 'robot',
  gainDb: 0,
};

const TAIL: FigureKind = { name: 'tail', unit: 'ms', decimals: 0 };

/** What the tries of the end of "Hé Beni" are called, which wake Beni or do not. */
const WAKE_UPS: TryWords = { counted: 'wake-ups', missed: 'no wake-up' };

/** The lines of ten tries of one figure, with the label above. */
const TEN_TAILS: Listing = { label: LABEL, figures: [TAIL], words: WAKE_UPS, total: 10 };

function measured(...figures: (number | null)[]): TryOutcome {
  return { kind: 'measured', figures };
}

/** A try that gave no figure, which the words of the measurement name. */
const MISSED: TryOutcome = { kind: 'missed' };
const CUT: TryOutcome = { kind: 'cut' };

/** The measurement of the listening cue, whose figures the lines of several figures are of. */
const CUE_LABEL: Label = { ...LABEL, measurement: 'echo of the listening cue' };
const ECHO: FigureKind = { name: 'echo', unit: 'ms', decimals: 0 };
const TAKE: FigureKind = { name: 'take', unit: 'ms', decimals: 0 };
const ECHOES: TryWords = { counted: 'echoes', missed: 'no echo' };
const TEN_CUES: Listing = { label: CUE_LABEL, figures: [ECHO, TAKE], words: ECHOES, total: 10 };

/**
 * The measurement of the range, whose figures are levels, a score that is cut and not rounded, and a
 * gap that a try may not give, and whose lines say that Beni woke.
 */
const RANGE_LABEL: Label = { ...LABEL, measurement: 'range at 1 m, seated' };
const NOISE: FigureKind = { name: 'noise', unit: 'dBFS', decimals: 1 };
const WAKE: FigureKind = { name: 'wake', unit: '', decimals: 2, isTruncated: true };
const GAP: FigureKind = { name: 'gap', unit: 'ms', decimals: 0 };
const RANGE_WORDS: TryWords = { counted: 'wake-ups', missed: 'no wake-up', measured: 'woke' };
const TEN_RANGES: Listing = {
  label: RANGE_LABEL,
  figures: [NOISE, WAKE, GAP],
  words: RANGE_WORDS,
  total: 10,
};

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
    expect(formatTry(TEN_TAILS, 4, MISSED)).toBe(
      'end of "Hé Beni"  output robot  microphone robot  gain 0 dB  try  4  no wake-up',
    );
    expect(formatTry(TEN_TAILS, 5, CUT)).toBe(
      'end of "Hé Beni"  output robot  microphone robot  gain 0 dB  try  5  cut',
    );
  });

  it("says a try that gave no figure in the words of its measurement, which the cue's tries do not call a wake-up", () => {
    expect(formatTry(TEN_CUES, 4, MISSED)).toBe(
      'echo of the listening cue  output robot  microphone robot  gain 0 dB  try  4  no echo',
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

  it('gives each figure of a measurement that has several, in the order of its figures, and a figure may be negative', () => {
    expect(formatTry(TEN_CUES, 1, measured(-128, 96))).toBe(
      'echo of the listening cue  output robot  microphone robot  gain 0 dB  try  1  echo -128 ms  take 96 ms',
    );
  });

  it('writes a figure to the decimals of its kind', () => {
    const listing: Listing = {
      ...TEN_TAILS,
      figures: [{ name: 'tail', unit: 'ms', decimals: 1 }],
    };

    expect(formatTry(listing, 1, measured(96))).toContain('  tail 96.0 ms');
  });

  it('refuses a try whose figures are not those of the measurement, which only a bug can give', () => {
    expect(() => formatTry(TEN_TAILS, 1, measured(96, 32))).toThrow(
      'a try of this measurement gives 1 figure, not 2',
    );
  });
});

describe('the line of a try whose figures may be missing, cut or beyond measure', () => {
  const RANGE_PREFIX = 'range at 1 m, seated  output robot  microphone robot  gain 0 dB';

  it('says the word of the measurement before the figures of a try that gave some', () => {
    expect(formatTry(TEN_RANGES, 3, measured(-61.2, 0.78, 288))).toBe(
      `${RANGE_PREFIX}  try  3  woke  noise -61.2 dBFS  wake 0.78  gap 288 ms`,
    );
  });

  it('says none, with no unit, for a figure that the try could not give', () => {
    expect(formatTry(TEN_RANGES, 3, measured(-61.2, 0.78, null))).toBe(
      `${RANGE_PREFIX}  try  3  woke  noise -61.2 dBFS  wake 0.78  gap none`,
    );
  });

  it.each([
    { figure: 0.499, written: '0.49' },
    { figure: 0.5, written: '0.50' },
    { figure: 0.78, written: '0.78' },
    { figure: 0.999, written: '0.99' },
    { figure: 0, written: '0.00' },
  ])(
    'cuts a figure of a kind that is cut and does not round it, $figure reading $written',
    ({ figure, written }) => {
      expect(formatTry(TEN_RANGES, 1, measured(-61.2, figure, 0))).toContain(`  wake ${written}  `);
    },
  );

  it('writes a figure with no unit with no space after it', () => {
    const listing: Listing = { ...TEN_RANGES, figures: [WAKE] };

    expect(formatTry(listing, 1, measured(0.78)).endsWith('  wake 0.78')).toBe(true);
  });

  it('writes minus infinity as -inf, with its unit, for the level of digital silence', () => {
    expect(formatTry(TEN_RANGES, 1, measured(Number.NEGATIVE_INFINITY, 0, 0))).toContain(
      '  noise -inf dBFS  ',
    );
  });

  it('lists a try with no wake-up with the figures that it read, in the words of the measurement', () => {
    expect(formatTry(TEN_RANGES, 4, { kind: 'missed', figures: [-61, 0.31, null] })).toBe(
      `${RANGE_PREFIX}  try  4  no wake-up  noise -61.0 dBFS  wake 0.31  gap none`,
    );
  });

  it('lists a try with no wake-up that read nothing as the measurements before did, by its words', () => {
    expect(formatTry(TEN_RANGES, 4, MISSED)).toBe(`${RANGE_PREFIX}  try  4  no wake-up`);
  });

  it('refuses the figures of a try with no wake-up that are not those of the measurement', () => {
    expect(() => formatTry(TEN_RANGES, 4, { kind: 'missed', figures: [-61] })).toThrow(
      'a try of this measurement gives 3 figures, not 1',
    );
  });
});

describe('the tries that are summed up', () => {
  it('count the tries that gave figures out of the tries, and leave out a cut try, which is neither', () => {
    const summary = summarizeTries(
      [TAIL],
      [measured(96), MISSED, CUT, measured(32), measured(64), CUT],
    );

    expect(summary.tries).toBe(4);
    expect(summary.withFigures).toBe(3);
  });

  it('take the median and the maximum of the figures of the tries that gave some', () => {
    const summary = summarizeTries(
      [TAIL],
      [measured(352), MISSED, measured(0), CUT, measured(96), measured(32), measured(128)],
    );

    // Five figures, 0 32 96 128 352: the median is the middle one.
    expect(summary.figures).toEqual([{ median: 96, maximum: 352 }]);
  });

  it('take the mean of the two in the middle for an even count of figures', () => {
    const summary = summarizeTries(
      [TAIL],
      [measured(32), measured(96), MISSED, measured(160), measured(64)],
    );

    // Four figures, 32 64 96 160: the mean of 64 and 96.
    expect(summary.figures).toEqual([{ median: 80, maximum: 160 }]);
  });

  it('keep the median and the maximum of each figure apart', () => {
    const summary = summarizeTries(
      [ECHO, TAKE],
      [measured(32, 100), measured(96, 40), measured(64, 70)],
    );

    expect(summary.figures).toEqual([
      { median: 64, maximum: 96 },
      { median: 70, maximum: 100 },
    ]);
  });

  it('take the maximum of figures that are all negative as the one nearest to zero', () => {
    const summary = summarizeTries([ECHO], [measured(-160), measured(-64), measured(-96)]);

    expect(summary.figures).toEqual([{ median: -96, maximum: -64 }]);
  });

  it('have no median and no maximum when no try gave a figure', () => {
    const summary = summarizeTries([TAIL], [MISSED, MISSED, CUT]);

    expect(summary.tries).toBe(2);
    expect(summary.withFigures).toBe(0);
    expect(summary.figures).toEqual([{ median: null, maximum: null }]);
  });

  it('leave out what a try with no wake-up read, which is listed and is not counted', () => {
    const summary = summarizeTries(
      [NOISE, WAKE, GAP],
      [measured(-60, 0.6, 96), { kind: 'missed', figures: [-20, 0.4, 32] }, measured(-62, 0.8, 64)],
    );

    expect(summary.tries).toBe(3);
    expect(summary.withFigures).toBe(2);
    expect(summary.figures).toEqual([
      { median: -61, maximum: -60 },
      { median: 0.7, maximum: 0.8 },
      { median: 80, maximum: 96 },
    ]);
  });

  it('take the median and the maximum of a figure over the tries that could give it', () => {
    const summary = summarizeTries(
      [NOISE, GAP],
      [measured(-60, 96), measured(-61, null), measured(-62, 160), measured(-63, null)],
    );

    // The gap was given by two of the four wake-ups, 96 and 160: their mean is the median.
    expect(summary.withFigures).toBe(4);
    expect(summary.figures).toEqual([
      { median: -61.5, maximum: -60 },
      { median: 128, maximum: 160 },
    ]);
  });

  it('have no median and no maximum for a figure that no try could give', () => {
    const summary = summarizeTries([GAP], [measured(null), measured(null)]);

    expect(summary.withFigures).toBe(2);
    expect(summary.figures).toEqual([{ median: null, maximum: null }]);
  });
});

describe('the line that sums the tries up', () => {
  it('gives the label, the wake-ups out of the tries, and the median and the maximum with their unit', () => {
    const line = formatSummary(TEN_TAILS, {
      tries: 10,
      withFigures: 9,
      figures: [{ median: 96, maximum: 352 }],
    });

    expect(line).toBe(
      'end of "Hé Beni"  output robot  microphone robot  gain 0 dB  wake-ups 9 of 10  tail median 96 ms  maximum 352 ms',
    );
  });

  it('says none, with no unit, for the median and the maximum of no wake-up', () => {
    const line = formatSummary(TEN_TAILS, {
      tries: 10,
      withFigures: 0,
      figures: [{ median: null, maximum: null }],
    });

    expect(line).toBe(
      'end of "Hé Beni"  output robot  microphone robot  gain 0 dB  wake-ups 0 of 10  tail median none  maximum none',
    );
  });

  it("counts what the measurement's words call the tries that gave figures: the echoes of the cue, not wake-ups", () => {
    const line = formatSummary(TEN_CUES, {
      tries: 10,
      withFigures: 9,
      figures: [
        { median: 288, maximum: 352 },
        { median: 104, maximum: 140 },
      ],
    });

    expect(line).toBe(
      'echo of the listening cue  output robot  microphone robot  gain 0 dB  echoes 9 of 10  echo median 288 ms  maximum 352 ms  take median 104 ms  maximum 140 ms',
    );
  });

  it('cuts the figures of a kind that is cut, and says none for a figure that no try gave', () => {
    const line = formatSummary(TEN_RANGES, {
      tries: 10,
      withFigures: 9,
      figures: [
        { median: -61.04, maximum: -58.25 },
        { median: 0.496, maximum: 0.999 },
        { median: null, maximum: null },
      ],
    });

    expect(line).toBe(
      'range at 1 m, seated  output robot  microphone robot  gain 0 dB  wake-ups 9 of 10  ' +
        'noise median -61.0 dBFS  maximum -58.3 dBFS  wake median 0.49  maximum 0.99  ' +
        'gap median none  maximum none',
    );
  });

  it('gives the figures of each kind in turn, to the decimals of the kind', () => {
    const line = formatSummary(
      { ...TEN_CUES, figures: [ECHO, { name: 'take', unit: 's', decimals: 3 }] },
      {
        tries: 10,
        withFigures: 10,
        figures: [
          { median: -80, maximum: 160 },
          { median: 0.1049, maximum: 0.14 },
        ],
      },
    );

    expect(line).toBe(
      'echo of the listening cue  output robot  microphone robot  gain 0 dB  echoes 10 of 10  echo median -80 ms  maximum 160 ms  take median 0.105 s  maximum 0.140 s',
    );
  });
});

describe('a figure as its lines print it, read back as a number', () => {
  it('is the figure to the decimals of its kind, so that what is worked out from it agrees with the line', () => {
    expect(printedFigure(NOISE, -6.04)).toBe(-6);
    expect(printedFigure(NOISE, -6.06)).toBe(-6.1);
    expect(printedFigure(TAIL, 352.4)).toBe(352);
  });

  it('is cut and not rounded for a kind that is cut', () => {
    expect(printedFigure(WAKE, 0.996)).toBe(0.99);
  });

  it('leaves a figure that is beyond measure as it is', () => {
    expect(printedFigure(NOISE, Number.NEGATIVE_INFINITY)).toBe(Number.NEGATIVE_INFINITY);
    expect(printedFigure(NOISE, Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(printedFigure(NOISE, Number.NaN)).toBeNaN();
  });
});
