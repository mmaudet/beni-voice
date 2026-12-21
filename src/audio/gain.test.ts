import { describe, expect, it } from 'vitest';

import type { AudioFrame } from './frames.ts';
import { applyGain, isGainDb } from './gain.ts';

// The expected values are the ticket's (#180, and #188 for the negative one), worked out by hand: 20
// dB is a factor of 10, 6 dB about 2 and 24 dB about 15.85, which a calculator gives.

/** A frame whose first samples are the given ones, and whose others are 0. */
function frameOf(...samples: readonly number[]): AudioFrame {
  const frame = new Int16Array(512);
  frame.set(samples);
  return frame;
}

describe('the gain on the microphone frames', () => {
  it('multiplies a sample of 1000 into 10000 at 20 dB', () => {
    expect(applyGain(frameOf(1000), 20)[0]).toBe(10_000);
  });

  it('keeps a sample at the top of the 16-bit range, 5000 at 20 dB giving 32767', () => {
    expect(applyGain(frameOf(5000), 20)[0]).toBe(32_767);
  });

  it('keeps a sample at the bottom of the 16-bit range, minus 5000 at 20 dB giving minus 32768', () => {
    expect(applyGain(frameOf(-5000), 20)[0]).toBe(-32_768);
  });

  it('leaves the frames as they are at 0 dB', () => {
    const frame = frameOf(1000, -1000, 32_767, -32_768, 1, -1);

    expect(applyGain(frame, 0)).toEqual(frame);
  });

  it('rounds each sample to the nearest whole number, 1000 giving 1995 at 6 dB and 15849 at 24 dB', () => {
    expect(applyGain(frameOf(1000), 6)[0]).toBe(1995);
    expect(applyGain(frameOf(1000), 24)[0]).toBe(15_849);
  });

  it('gives a frame of the same length, each sample of it as the gain makes it', () => {
    const gained = applyGain(frameOf(1000, -1000, 5000, 0, 3), 20);

    expect(gained).toHaveLength(512);
    expect([...gained.slice(0, 5)]).toEqual([10_000, -10_000, 32_767, 0, 30]);
    expect(gained.slice(5).every((sample) => sample === 0)).toBe(true);
  });

  it('does not change the frame that it is given, which every reader of the audio shares', () => {
    const frame = frameOf(1000, -5000);

    applyGain(frame, 20);
    applyGain(frame, 0);

    expect([...frame.slice(0, 2)]).toEqual([1000, -5000]);
  });

  it.each([-1, 25, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses a gain of %s dB, which is no whole number of dB from 0 to 24',
    (gainDb) => {
      expect(() => applyGain(frameOf(1000), gainDb)).toThrow(RangeError);
    },
  );
});

describe('the gains that a setting or an option may ask for', () => {
  it.each([0, 1, 12, 24])('accepts %s dB, a whole number from 0 to 24', (gainDb) => {
    expect(isGainDb(gainDb)).toBe(true);
  });

  it.each([-1, 25, 0.5, Number.NaN, Number.POSITIVE_INFINITY])('refuses %s dB', (gainDb) => {
    expect(isGainDb(gainDb)).toBe(false);
  });
});
