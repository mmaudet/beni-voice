import { describe, expect, it } from 'vitest';

import { formatMeasurement, type Measurement } from './line.ts';

/** A half second of audio at the given elapsed time, with the figures that the test is about. */
function measurementOf(overrides: Partial<Measurement>): Measurement {
  return {
    seconds: 0.5,
    level: { rmsDbfs: -30.1, peakDbfs: -30.1 },
    probability: 0,
    score: 0,
    ...overrides,
  };
}

describe('the line that a half second of audio prints', () => {
  it('gives the elapsed time, the RMS and the peak in dBFS, the probability and the score', () => {
    const line = formatMeasurement({
      seconds: 1.5,
      level: { rmsDbfs: -44.874, peakDbfs: -6.0206 },
      probability: 0.4012,
      score: 0.88,
    });

    expect(line).toBe('   1.5 s  rms  -44.9 dBFS  peak   -6.0 dBFS  voice 0.40  wake 0.88');
  });

  it('keeps its columns where they are for the loud and the quiet, and for a long run', () => {
    const quiet = formatMeasurement(
      measurementOf({ seconds: 9.5, level: { rmsDbfs: -61.2, peakDbfs: -48 } }),
    );
    const loud = formatMeasurement(
      measurementOf({ seconds: 10, level: { rmsDbfs: -3.04, peakDbfs: 0 } }),
    );
    const long = formatMeasurement(measurementOf({ seconds: 3600.5 }));

    expect(quiet).toBe('   9.5 s  rms  -61.2 dBFS  peak  -48.0 dBFS  voice 0.00  wake 0.00');
    expect(loud).toBe('  10.0 s  rms   -3.0 dBFS  peak    0.0 dBFS  voice 0.00  wake 0.00');
    expect(long).toBe('3600.5 s  rms  -30.1 dBFS  peak  -30.1 dBFS  voice 0.00  wake 0.00');
  });

  it('says -inf for the level of digital silence', () => {
    const line = formatMeasurement(
      measurementOf({
        level: { rmsDbfs: Number.NEGATIVE_INFINITY, peakDbfs: Number.NEGATIVE_INFINITY },
      }),
    );

    expect(line).toBe('   0.5 s  rms   -inf dBFS  peak   -inf dBFS  voice 0.00  wake 0.00');
  });

  it('tells a peak just under full scale, which is -0.0 dBFS, from one at it, which is 0.0', () => {
    const justUnder = formatMeasurement(
      measurementOf({ level: { rmsDbfs: -20, peakDbfs: -0.000_265 } }),
    );
    const atIt = formatMeasurement(measurementOf({ level: { rmsDbfs: -20, peakDbfs: 0 } }));

    expect(justUnder).toContain('peak   -0.0 dBFS');
    expect(atIt).toContain('peak    0.0 dBFS');
  });

  // The thresholds are 0.5 and 0.35, and a figure is compared with them: it reads 0.50 only from
  // 0.5 up, so that it is cut to its two decimals and not rounded to them.
  it.each([
    { figure: 0, printed: '0.00' },
    { figure: 0.004_99, printed: '0.00' },
    { figure: 0.57, printed: '0.57' },
    { figure: 0.349_999_94, printed: '0.34' },
    { figure: 0.499_999_94, printed: '0.49' },
    { figure: 0.5, printed: '0.50' },
    { figure: 0.999, printed: '0.99' },
    { figure: 1, printed: '1.00' },
  ])('prints a probability and a score of $figure as $printed', ({ figure, printed }) => {
    const line = formatMeasurement(measurementOf({ probability: figure, score: figure }));

    expect(line).toContain(`voice ${printed}  wake ${printed}`);
  });
});
