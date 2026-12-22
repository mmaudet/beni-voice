import { describe, expect, it } from 'vitest';

import { type AudioFrame, FRAME_SAMPLES } from './frames.ts';
import { fromDbfs, LevelWindow } from './level.ts';

// dBFS counts from a sample of 32768, the full scale of 16 bits, which is 0 dBFS: half of it is
// minus 6.02 dBFS, a tenth of it minus 20 dBFS. The expected values are worked out by hand from
// that, and from the root mean square of the samples.

/** A frame where every sample is the same. */
function constantFrame(sample: number): AudioFrame {
  return new Int16Array(FRAME_SAMPLES).fill(sample);
}

/** A frame whose first sample is the given one and whose others are 0. */
function frameWithOneSample(sample: number): AudioFrame {
  const frame = new Int16Array(FRAME_SAMPLES);
  frame[0] = sample;
  return frame;
}

/** A square wave: the samples go one after the other from the amplitude to its opposite. */
function squareFrame(amplitude: number): AudioFrame {
  return Int16Array.from({ length: FRAME_SAMPLES }, (_, index) =>
    index % 2 === 0 ? amplitude : -amplitude,
  );
}

describe('the level of a window of frames, in dBFS', () => {
  it('is minus 6.02 dBFS, in RMS and in peak, for samples that are half of full scale', () => {
    const window = new LevelWindow();
    window.add(constantFrame(16_384));

    const level = window.take();

    expect(level.rmsDbfs).toBeCloseTo(-6.02, 2);
    expect(level.peakDbfs).toBeCloseTo(-6.02, 2);
  });

  it('counts the negative samples as the positive ones, a square wave of 8192 being minus 12.04 dBFS', () => {
    const window = new LevelWindow();
    window.add(squareFrame(8_192));

    const level = window.take();

    expect(level.rmsDbfs).toBeCloseTo(-12.04, 2);
    expect(level.peakDbfs).toBeCloseTo(-12.04, 2);
  });

  it('is 0 dBFS in peak for the lowest sample that 16 bits hold, which is full scale', () => {
    const window = new LevelWindow();
    window.add(frameWithOneSample(-32_768));

    expect(window.take().peakDbfs).toBeCloseTo(0, 5);
  });

  it('is far lower in RMS than in peak for one loud sample in a silence', () => {
    const window = new LevelWindow();
    window.add(frameWithOneSample(16_384));

    const level = window.take();

    // The peak is minus 6.02 dBFS. The power of one sample in 512, which is 2 to the 9th, is 9 times
    // 3.01 dB under it, which is 27.09 dB: minus 33.11 dBFS.
    expect(level.peakDbfs).toBeCloseTo(-6.02, 2);
    expect(level.rmsDbfs).toBeCloseTo(-33.11, 2);
  });

  it('is minus infinity for digital silence', () => {
    const window = new LevelWindow();
    window.add(constantFrame(0));

    const level = window.take();

    expect(level.rmsDbfs).toBe(Number.NEGATIVE_INFINITY);
    expect(level.peakDbfs).toBe(Number.NEGATIVE_INFINITY);
  });

  it('takes all the frames of the window together: the RMS of a loud frame and a silent one is 3.01 dB under the loud one', () => {
    const window = new LevelWindow();
    window.add(constantFrame(16_384));
    window.add(constantFrame(0));

    const level = window.take();

    expect(level.rmsDbfs).toBeCloseTo(-9.03, 2);
    expect(level.peakDbfs).toBeCloseTo(-6.02, 2);
  });

  it('starts again with the next window, which knows nothing of the one before', () => {
    const window = new LevelWindow();
    window.add(constantFrame(16_384));
    window.take();
    window.add(constantFrame(3_277));

    const level = window.take();

    // A tenth of full scale, to the nearest sample.
    expect(level.rmsDbfs).toBeCloseTo(-20, 2);
    expect(level.peakDbfs).toBeCloseTo(-20, 2);
  });

  it('is minus infinity for a window that holds no frame', () => {
    const level = new LevelWindow().take();

    expect(level.rmsDbfs).toBe(Number.NEGATIVE_INFINITY);
    expect(level.peakDbfs).toBe(Number.NEGATIVE_INFINITY);
  });
});

describe('the amplitude of a level in dBFS', () => {
  it('is the full scale of 16 bits, 32768, at 0 dBFS', () => {
    expect(fromDbfs(0)).toBe(32_768);
  });

  it('is a tenth of it at minus 20 dBFS, and half of it at minus 6.02 dBFS', () => {
    expect(fromDbfs(-20)).toBeCloseTo(3_276.8, 5);
    expect(fromDbfs(-6.02)).toBeCloseTo(16_384, -1);
  });

  it('is what the level of a sample, in dBFS, comes back to', () => {
    const window = new LevelWindow();
    window.add(constantFrame(1_234));

    expect(fromDbfs(window.take().peakDbfs)).toBeCloseTo(1_234, 5);
  });
});
