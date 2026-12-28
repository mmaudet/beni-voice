import { describe, expect, it } from 'vitest';

import { formatMeasurement } from '../measuring/line.ts';
import {
  DELAY,
  FILTERED,
  formatEchoTotal,
  formatOwnVoiceTotal,
  formatPhraseLine,
  formatPhraseTotal,
  formatSecondLine,
  LEFT,
  SCALE,
  SILENCE,
  WAKE,
} from '../measuring/own-voice-lines.ts';
import { formatSummary, formatTry, type Listing, type TryOutcome } from '../measuring/tries.ts';
import {
  parseCueSummaryLine,
  parseCueTryLine,
  parseMeasuredLine,
  parseOwnVoiceLine,
  parseRangeSummaryLine,
  parseRangeTryLine,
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

describe('the figures that a test reads back from the lines of the tries of the range', () => {
  const label = {
    measurement: 'range at 1 m, robot seated',
    output: 'robot',
    microphone: 'robot',
    gainDb: 0,
  } as const;
  const listing: Listing = {
    label,
    figures: [
      { name: 'noise', unit: 'dBFS', decimals: 1 },
      { name: 'rms', unit: 'dBFS', decimals: 1 },
      { name: 'peak', unit: 'dBFS', decimals: 1 },
      { name: 'voice', unit: '', decimals: 2, isTruncated: true },
      { name: 'wake', unit: '', decimals: 2, isTruncated: true },
      { name: 'gap', unit: 'ms', decimals: 0 },
    ],
    words: { counted: 'wake-ups', missed: 'no wake-up', measured: 'woke' },
    total: 10,
  };

  it.each<{ outcome: TryOutcome; read: object }>([
    {
      outcome: { kind: 'measured', figures: [-59.24, -19.3, -5.94, 0.9791, 0.7831, 448] },
      read: {
        outcome: 'woke',
        figures: {
          noiseDbfs: -59.2,
          rmsDbfs: -19.3,
          peakDbfs: -5.9,
          voice: 0.97,
          wake: 0.78,
          gapMs: 448,
        },
      },
    },
    {
      // A voice that stopped for no second stretch, which the line says "none" of, and no level.
      outcome: {
        kind: 'measured',
        figures: [-32.4, -Infinity, -Infinity, 0, 0.5, null],
      },
      read: {
        outcome: 'woke',
        figures: {
          noiseDbfs: -32.4,
          rmsDbfs: -Infinity,
          peakDbfs: -Infinity,
          voice: 0,
          wake: 0.5,
          gapMs: null,
        },
      },
    },
    {
      outcome: { kind: 'missed', figures: [-59.2, -45.1, -30, 0.91, 0.31, null] },
      read: {
        outcome: 'no wake-up',
        figures: {
          noiseDbfs: -59.2,
          rmsDbfs: -45.1,
          peakDbfs: -30,
          voice: 0.91,
          wake: 0.31,
          gapMs: null,
        },
      },
    },
    { outcome: { kind: 'cut' }, read: { outcome: 'cut', figures: null } },
  ])('are those of the line of a try that $outcome.kind', ({ outcome, read }) => {
    expect(parseRangeTryLine(formatTry(listing, 7, outcome))).toEqual({
      ...label,
      number: 7,
      ...read,
    });
  });

  it('are those of the label that names the condition, which holds a comma and spaces', () => {
    const line = formatTry(
      { ...listing, label: { ...label, measurement: 'range at 3 m, robot standing', gainDb: 12 } },
      3,
      { kind: 'measured', figures: [-59.2, -19.3, -5.9, 0.9, 0.7, 64] },
    );

    expect(parseRangeTryLine(line)).toMatchObject({
      measurement: 'range at 3 m, robot standing',
      gainDb: 12,
      number: 3,
      outcome: 'woke',
    });
  });

  it('are those of the line that sums the tries up, the medians and the maxima of each figure', () => {
    const line = formatSummary(listing, {
      tries: 10,
      withFigures: 9,
      figures: [
        { median: -42.14, maximum: -24.1 },
        { median: -24.1, maximum: -12 },
        { median: -24.1, maximum: -12 },
        { median: 0.95, maximum: 0.97 },
        { median: 0.75, maximum: 0.95 },
        { median: 448, maximum: 960 },
      ],
    });

    expect(parseRangeSummaryLine(line)).toEqual({
      ...label,
      wakeUps: 9,
      tries: 10,
      noise: { median: -42.1, maximum: -24.1 },
      rms: { median: -24.1, maximum: -12 },
      peak: { median: -24.1, maximum: -12 },
      voice: { median: 0.95, maximum: 0.97 },
      wake: { median: 0.75, maximum: 0.95 },
      gap: { median: 448, maximum: 960 },
    });
  });

  it('are none for the medians and the maxima of no wake-up, and of a gap that no try gave', () => {
    const none = { median: null, maximum: null };
    const noWakeUp = formatSummary(listing, {
      tries: 3,
      withFigures: 0,
      figures: [none, none, none, none, none, none],
    });
    const noGap = formatSummary(listing, {
      tries: 3,
      withFigures: 3,
      figures: [
        { median: -59.2, maximum: -59.2 },
        { median: -Infinity, maximum: -Infinity },
        { median: -Infinity, maximum: -Infinity },
        { median: 0.9, maximum: 0.9 },
        { median: 0.7, maximum: 0.7 },
        none,
      ],
    });

    expect(parseRangeSummaryLine(noWakeUp)).toEqual({
      ...label,
      wakeUps: 0,
      tries: 3,
      noise: none,
      rms: none,
      peak: none,
      voice: none,
      wake: none,
      gap: none,
    });
    expect(parseRangeSummaryLine(noGap)).toMatchObject({
      wakeUps: 3,
      rms: { median: -Infinity, maximum: -Infinity },
      gap: none,
    });
  });

  it.each([
    '',
    'Condition 1 of 1: 1 m, robot seated. Place the robot and yourself as it says, then press Enter.',
    'end of "Hé Beni"  output robot  microphone robot  gain 0 dB  try 1  tail 288 ms',
    'range at 1 m, robot seated  output robot  microphone robot  gain 0 dB  try 1  woke  noise -59.2 dBFS',
    'range at 1 m, robot seated  output robot  microphone robot  gain 0 dB  try 1  woke  noise -59.2 dBFS  rms -19.3 dBFS  peak -5.9 dBFS  voice 0.97  wake 0.78  gap ms',
    'range at 1 m, robot seated  output robot  microphone robot  gain 0 dB  wake-ups 9 of 10  noise median -59.2 dBFS',
  ])('are none for the line "%s", which is no line of them', (line) => {
    expect(parseRangeTryLine(line)).toBeNull();
    expect(parseRangeSummaryLine(line)).toBeNull();
  });
});

describe("the figures that a test reads back from the lines of the wake word over Beni's own voice", () => {
  const label = {
    measurement: 'own voice, "Hé Beni" at 1 m',
    output: 'robot',
    microphone: 'robot',
    gainDb: 0,
  } as const;
  const listing: Listing = {
    label,
    figures: [DELAY, SCALE, LEFT, FILTERED, SILENCE, WAKE],
    words: { counted: 'echoes', missed: 'no echo' },
    total: 20,
  };
  const prefix = `${label.measurement}  output robot  microphone robot  gain 0 dB  try  3`;
  const series = {
    measurement: "wake word over Beni's own voice",
    output: 'robot',
    microphone: 'robot',
    gainDb: 0,
  } as const;
  const seriesLabel = `${series.measurement}  output robot  microphone robot  gain 0 dB`;

  it.each<{ outcome: TryOutcome; read: object }>([
    {
      outcome: { kind: 'measured', figures: [360.4, 0.5, -25.54, -40.26, -65.08, 0.1234] },
      read: {
        outcome: 'echo',
        delayMs: 360,
        scale: 0.5,
        leftDbfs: -25.5,
        filteredDbfs: -40.3,
        silenceDbfs: -65.1,
        wake: 0.12,
      },
    },
    {
      // A try that heard none of the answer's echo: its levels and its score are all the same.
      outcome: { kind: 'missed', figures: [null, null, -50.26, -50.26, -56.3, 0.499] },
      read: {
        outcome: 'no echo',
        delayMs: null,
        scale: null,
        leftDbfs: -50.3,
        filteredDbfs: -50.3,
        silenceDbfs: -56.3,
        wake: 0.49,
      },
    },
    {
      outcome: { kind: 'measured', figures: [1_024, 0.62, -Infinity, -Infinity, -62.5, null] },
      read: {
        outcome: 'echo',
        delayMs: 1_024,
        scale: 0.62,
        leftDbfs: -Infinity,
        filteredDbfs: -Infinity,
        silenceDbfs: -62.5,
        wake: null,
      },
    },
    {
      outcome: { kind: 'cut' },
      read: {
        outcome: 'cut',
        delayMs: null,
        scale: null,
        leftDbfs: null,
        filteredDbfs: null,
        silenceDbfs: null,
        wake: null,
      },
    },
  ])('are those of the line of a try that $outcome.kind', ({ outcome, read }) => {
    expect(parseOwnVoiceLine(formatTry(listing, 3, outcome))).toEqual({
      kind: 'try',
      ...label,
      number: 3,
      ...read,
    });
  });

  it('are those of the line of a second, with the phrases that overlap it, if any', () => {
    expect(
      parseOwnVoiceLine(
        formatSecondLine(
          prefix,
          { second: 12, wake: 0.45, phrases: [] },
          { heardDbfs: -21.24, leftDbfs: -50.26, filteredDbfs: -52.04, silenceDbfs: -56.3 },
        ),
      ),
    ).toEqual({
      kind: 'second',
      ...label,
      try: 3,
      second: 12,
      wake: 0.45,
      heardDbfs: -21.2,
      leftDbfs: -50.3,
      filteredDbfs: -52,
      silenceDbfs: -56.3,
      phrases: [],
    });
    expect(
      parseOwnVoiceLine(
        formatSecondLine(
          prefix,
          { second: 4, wake: 0.8, phrases: [1, 2] },
          {
            heardDbfs: -30,
            leftDbfs: Number.NEGATIVE_INFINITY,
            filteredDbfs: Number.NEGATIVE_INFINITY,
            silenceDbfs: -56.3,
          },
        ),
      ),
    ).toMatchObject({
      kind: 'second',
      second: 4,
      heardDbfs: -30,
      leftDbfs: -Infinity,
      filteredDbfs: -Infinity,
      phrases: [1, 2],
    });
  });

  it('are those of the line of a phrase, and none for the second of one that ended before the answer', () => {
    expect(
      parseOwnVoiceLine(formatPhraseLine(prefix, { phrase: 2, wake: 0.8123, second: 5 })),
    ).toEqual({ kind: 'phrase', ...label, try: 3, phrase: 2, second: 5, wake: 0.81 });
    expect(
      parseOwnVoiceLine(formatPhraseLine(prefix, { phrase: 1, wake: 0, second: null })),
    ).toMatchObject({ kind: 'phrase', phrase: 1, second: null, wake: 0 });
  });

  it('are those of the line that sums the echoes of a condition up, the median and the maximum of each figure', () => {
    const line = formatSummary(listing, {
      tries: 20,
      withFigures: 19,
      figures: [
        { median: 361, maximum: 392 },
        { median: 0.5, maximum: 0.61 },
        { median: -63.04, maximum: -40.2 },
        { median: -64.26, maximum: -41.3 },
        { median: -63.5, maximum: -26.7 },
        { median: 0.12, maximum: 0.45 },
      ],
    });

    expect(parseOwnVoiceLine(line)).toEqual({
      kind: 'summary',
      ...label,
      echoes: 19,
      tries: 20,
      delay: { median: 361, maximum: 392 },
      scale: { median: 0.5, maximum: 0.61 },
      left: { median: -63, maximum: -40.2 },
      filtered: { median: -64.3, maximum: -41.3 },
      silence: { median: -63.5, maximum: -26.7 },
      wake: { median: 0.12, maximum: 0.45 },
    });
  });

  it('are none for the medians and the maxima of tries that found no echo', () => {
    const none = { median: null, maximum: null };
    const line = formatSummary(listing, {
      tries: 2,
      withFigures: 0,
      figures: [none, none, none, none, none, none],
    });

    expect(parseOwnVoiceLine(line)).toMatchObject({
      kind: 'summary',
      echoes: 0,
      tries: 2,
      delay: none,
      scale: none,
      left: none,
      filtered: none,
      silence: none,
      wake: none,
    });
  });

  it("are those of the lines that sum the whole run up: Beni's own voice, the phrases of a distance, and the echo", () => {
    expect(
      parseOwnVoiceLine(
        formatOwnVoiceTotal(seriesLabel, {
          seconds: 86,
          answerSeconds: 90,
          highest: 0.4567,
          atLeast: [
            { level: 0.5, seconds: 0 },
            { level: 0.4, seconds: 1 },
            { level: 0.3, seconds: 3 },
          ],
        }),
      ),
    ).toEqual({
      kind: 'own voice',
      ...series,
      seconds: 86,
      answerSeconds: 90,
      highest: 0.45,
      atLeast: [
        { level: 0.5, seconds: 0 },
        { level: 0.4, seconds: 1 },
        { level: 0.3, seconds: 3 },
      ],
    });
    expect(
      parseOwnVoiceLine(
        formatPhraseTotal(seriesLabel, 3, {
          count: 10,
          median: 0.62,
          lowest: 0.1,
          highest: 0.97,
          atLeast: { level: 0.5, phrases: 7 },
        }),
      ),
    ).toEqual({
      kind: 'phrases',
      ...series,
      distanceM: 3,
      phrases: 10,
      median: 0.62,
      lowest: 0.1,
      highest: 0.97,
      atLeast: 7,
    });
    expect(
      parseOwnVoiceLine(
        formatEchoTotal(seriesLabel, {
          found: 19,
          tries: 20,
          delayMedianMs: 361.4,
          spreadMs: 14.2,
          leftMedianDbfs: -63.04,
          filteredMedianDbfs: -64.26,
          silenceMedianDbfs: -63.5,
        }),
      ),
    ).toEqual({
      kind: 'echo',
      ...series,
      found: 19,
      tries: 20,
      delayMedianMs: 361,
      spreadMs: 14,
      leftMedianDbfs: -63,
      filteredMedianDbfs: -64.3,
      silenceMedianDbfs: -63.5,
    });
  });

  it('are none for the figures of lines that have none to give', () => {
    expect(
      parseOwnVoiceLine(
        formatOwnVoiceTotal(seriesLabel, {
          seconds: 0,
          answerSeconds: 4,
          highest: null,
          atLeast: [{ level: 0.5, seconds: 0 }],
        }),
      ),
    ).toMatchObject({ kind: 'own voice', seconds: 0, answerSeconds: 4, highest: null });
    expect(
      parseOwnVoiceLine(
        formatPhraseTotal(seriesLabel, 1, {
          count: 0,
          median: null,
          lowest: null,
          highest: null,
          atLeast: { level: 0.5, phrases: 0 },
        }),
      ),
    ).toMatchObject({ kind: 'phrases', phrases: 0, median: null, lowest: null, highest: null });
    expect(
      parseOwnVoiceLine(
        formatEchoTotal(seriesLabel, {
          found: 0,
          tries: 2,
          delayMedianMs: null,
          spreadMs: null,
          leftMedianDbfs: null,
          filteredMedianDbfs: null,
          silenceMedianDbfs: null,
        }),
      ),
    ).toMatchObject({
      kind: 'echo',
      found: 0,
      delayMedianMs: null,
      spreadMs: null,
      leftMedianDbfs: null,
      filteredMedianDbfs: null,
      silenceMedianDbfs: null,
    });
  });

  it.each([
    '',
    'Try 1 of 20: Beni says one of its long answers in a second: stay silent.',
    'Condition 1 of 2: nobody speaks. Press Enter to start its first try.',
    'echo of the listening cue  output robot  microphone robot  gain 0 dB  try 1  echo 352 ms  take 112 ms',
    'end of "Hé Beni"  output robot  microphone robot  gain 0 dB  try 1  tail 288 ms',
    'own voice, nobody speaking  output robot  microphone robot  gain 0 dB  try 1  delay ms',
    'own voice, nobody speaking  output robot  microphone robot  gain 0 dB  try 1  second 1  wake 0.12',
    "wake word over Beni's own voice  output robot  microphone robot  gain 0 dB  echo  found in 2 tries",
  ])('are none for the line "%s", which is no line of them', (line) => {
    expect(parseOwnVoiceLine(line)).toBeNull();
  });
});
