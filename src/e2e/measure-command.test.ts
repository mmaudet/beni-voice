import { describe, expect, it } from 'vitest';

import { formatMeasurement } from '../measuring/line.ts';
import { parseMeasuredLine } from './measure-command.ts';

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
