import { describe, expect, it } from 'vitest';

import { formatMeasurement } from '../measuring/line.ts';
import { formatSummary, formatTry, type Listing, type TryOutcome } from '../measuring/tries.ts';
import {
  parseCueSummaryLine,
  parseCueTryLine,
  parseMeasuredLine,
  parseSummaryLine,
  parseTryLine,
} from './measure-command.ts';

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
    words: { counted: 'wake-ups', missed: 'no wake-up' },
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
      withFigures: 9,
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
      withFigures: 0,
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

describe('the figures that a test reads back from the lines of the tries of the echo of the cue', () => {
  const label = {
    measurement: 'echo of the listening cue',
    output: 'robot',
    microphone: 'robot',
    gainDb: 0,
  };
  const withTake: Listing = {
    label: { measurement: label.measurement, output: 'robot', microphone: 'robot', gainDb: 0 },
    figures: [
      { name: 'echo', unit: 'ms', decimals: 0 },
      { name: 'take', unit: 'ms', decimals: 0 },
    ],
    words: { counted: 'echoes', missed: 'no echo' },
    total: 10,
  };
  const withoutTake: Listing = {
    ...withTake,
    label: { ...withTake.label, output: 'mac', microphone: 'mac' },
    figures: [{ name: 'echo', unit: 'ms', decimals: 0 }],
  };

  it.each<{ outcome: TryOutcome; read: object }>([
    {
      outcome: { kind: 'measured', figures: [352, 112] },
      read: { outcome: 'measured', echoMs: 352, takeMs: 112 },
    },
    {
      outcome: { kind: 'measured', figures: [-128, 96] },
      read: { outcome: 'measured', echoMs: -128, takeMs: 96 },
    },
    { outcome: { kind: 'missed' }, read: { outcome: 'no echo', echoMs: null, takeMs: null } },
    { outcome: { kind: 'cut' }, read: { outcome: 'cut', echoMs: null, takeMs: null } },
  ])('are those of the line of a try that $outcome.kind, with its echo and its take', (test) => {
    expect(parseCueTryLine(formatTry(withTake, 7, test.outcome))).toEqual({
      ...label,
      number: 7,
      ...test.read,
    });
  });

  it('are those of the line of a try on the Mac, which has an echo and no take', () => {
    expect(parseCueTryLine(formatTry(withoutTake, 3, { kind: 'measured', figures: [64] }))).toEqual(
      {
        ...label,
        output: 'mac',
        microphone: 'mac',
        number: 3,
        outcome: 'measured',
        echoMs: 64,
        takeMs: null,
      },
    );
  });

  it('are those of the line that sums the tries up, the echo and the take', () => {
    const line = formatSummary(withTake, {
      tries: 10,
      withFigures: 9,
      figures: [
        { median: 352, maximum: 1_024 },
        { median: 112, maximum: 160 },
      ],
    });

    expect(parseCueSummaryLine(line)).toEqual({
      ...label,
      echoes: 9,
      tries: 10,
      echo: { medianMs: 352, maximumMs: 1_024 },
      take: { medianMs: 112, maximumMs: 160 },
    });
  });

  it('are those of the line that sums the tries up on the Mac, whose take is null', () => {
    const line = formatSummary(withoutTake, {
      tries: 4,
      withFigures: 4,
      figures: [{ median: -32, maximum: 96 }],
    });

    expect(parseCueSummaryLine(line)).toEqual({
      ...label,
      output: 'mac',
      microphone: 'mac',
      echoes: 4,
      tries: 4,
      echo: { medianMs: -32, maximumMs: 96 },
      take: null,
    });
  });

  it('are none for the median and the maximum of no echo', () => {
    const line = formatSummary(withTake, {
      tries: 3,
      withFigures: 0,
      figures: [
        { median: null, maximum: null },
        { median: null, maximum: null },
      ],
    });

    expect(parseCueSummaryLine(line)).toMatchObject({
      echoes: 0,
      tries: 3,
      echo: { medianMs: null, maximumMs: null },
      take: { medianMs: null, maximumMs: null },
    });
  });

  it.each([
    '',
    'Beni says its cue now: stay silent.',
    'end of "Hé Beni"  output robot  microphone mac  gain 12 dB  try 1  tail 288 ms',
    'end of "Hé Beni"  output robot  microphone mac  gain 12 dB  wake-ups 9 of 10  tail median 288 ms  maximum 352 ms',
    'echo of the listening cue  output robot  microphone robot  gain 0 dB  try 1  echo ms',
  ])('are none for the line "%s", which is no line of them', (line) => {
    expect(parseCueTryLine(line)).toBeNull();
    expect(parseCueSummaryLine(line)).toBeNull();
  });
});
