import { describe, expect, it } from 'vitest';

import { formatMeasurement } from '../measuring/line.ts';
import { formatSummary, formatTry, type Listing, type TryOutcome } from '../measuring/tries.ts';
import { parseMeasuredLine, parseSummaryLine, parseTryLine } from './measure-command.ts';

describe('the figures that a test reads back from a line of the measuring command', () => {
  it('are those that the line was written from, to the digits that it prints', () => {
    const line = formatMeasurement({
      seconds: 12.5,
      level: { rmsDbfs: -44.874, peakDbfs: -6.0206 },
      probability: 0.4012,
      score: 0.88,
    });

    expect(parseMeasuredLine(line)).toEqual({
      seconds: 12.5,
      rmsDbfs: -44.9,
      peakDbfs: -6,
      voice: 0.4,
      wake: 0.88,
    });
  });

  it('are minus infinity for the level of digital silence', () => {
    const line = formatMeasurement({
      seconds: 0.5,
      level: { rmsDbfs: Number.NEGATIVE_INFINITY, peakDbfs: Number.NEGATIVE_INFINITY },
      probability: 0,
      score: 0,
    });

    expect(parseMeasuredLine(line)).toEqual({
      seconds: 0.5,
      rmsDbfs: Number.NEGATIVE_INFINITY,
      peakDbfs: Number.NEGATIVE_INFINITY,
      voice: 0,
      wake: 0,
    });
  });

  it.each([
    '',
    "Measuring what Beni hears through the robot's microphone, with no trial gain.",
    '{"level":"info","event":"turn_started"}',
    '   0.5 s  rms  -30.1 dBFS  peak  -30.1 dBFS  voice 0.00',
  ])('are none for the line "%s", which is no line of figures', (line) => {
    expect(parseMeasuredLine(line)).toBeNull();
  });
});

describe('the figures that a test reads back from the lines of the tries', () => {
  const listing: Listing = {
    label: { measurement: 'end of "Hé Beni"', output: 'robot', microphone: 'mac', gainDb: 12 },
    figures: [{ name: 'tail', unit: 'ms', decimals: 0 }],
    words: { measured: 'wake-ups', missed: 'no wake-up' },
    total: 10,
  };
  const label = {
    measurement: 'end of "Hé Beni"',
    output: 'robot',
    microphone: 'mac',
    gainDb: 12,
  };

  it.each<{ outcome: TryOutcome; read: object }>([
    {
      outcome: { kind: 'measured', figures: [288] },
      read: { outcome: 'measured', tailMs: 288 },
    },
    { outcome: { kind: 'missed' }, read: { outcome: 'no wake-up', tailMs: null } },
    { outcome: { kind: 'cut' }, read: { outcome: 'cut', tailMs: null } },
  ])('are those of the line of a try that $outcome.kind', ({ outcome, read }) => {
    expect(parseTryLine(formatTry(listing, 7, outcome))).toEqual({ ...label, number: 7, ...read });
  });

  it('are those of the line that sums the tries up', () => {
    const line = formatSummary(listing, {
      tries: 10,
      measured: 9,
      figures: [{ median: 288, maximum: 352 }],
    });

    expect(parseSummaryLine(line)).toEqual({
      ...label,
      wakeUps: 9,
      tries: 10,
      medianMs: 288,
      maximumMs: 352,
    });
  });

  it('are none for the median and the maximum of no wake-up', () => {
    const line = formatSummary(listing, {
      tries: 3,
      measured: 0,
      figures: [{ median: null, maximum: null }],
    });

    expect(parseSummaryLine(line)).toMatchObject({
      wakeUps: 0,
      tries: 3,
      medianMs: null,
      maximumMs: null,
    });
  });

  it.each([
    '',
    'Try 1 of 3: say "Hé Beni" now, then stay silent.',
    '   0.5 s  rms  -30.1 dBFS  peak  -30.1 dBFS  voice 0.00  wake 0.00',
    'end of "Hé Beni"  output robot  microphone mac  gain 12 dB  try 1  tail ms',
  ])('are none for the line "%s", which is no line of the tries', (line) => {
    expect(parseTryLine(line)).toBeNull();
    expect(parseSummaryLine(line)).toBeNull();
  });
});
