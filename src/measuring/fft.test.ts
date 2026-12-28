import { describe, expect, it } from 'vitest';

import { fft, nextPowerOfTwo } from './fft.ts';

// The transform is held to the values that a transform is known by: those that its definition gives
// for a few small inputs, worked out by hand or from the closed form of the transform of a ramp,
// and not those that another transform of the code would give.

/** The transform of the real numbers, as `[re, im]` of each bin. */
function transform(samples: readonly number[]): [number[], number[]] {
  const re = Float64Array.from(samples);
  const im = new Float64Array(samples.length);
  fft(re, im, false);
  return [[...re], [...im]];
}

/** Each bin is the value that is expected of it, to nine decimals. */
function expectBins(actual: readonly number[], expected: readonly number[]): void {
  expect(actual).toHaveLength(expected.length);
  for (const [index, value] of expected.entries()) {
    expect(actual[index]).toBeCloseTo(value, 9);
  }
}

describe('the Fourier transform', () => {
  it('gives a flat spectrum for an impulse, and an impulse at the first bin for a constant', () => {
    const [impulseRe, impulseIm] = transform([1, 0, 0, 0]);
    expectBins(impulseRe, [1, 1, 1, 1]);
    expectBins(impulseIm, [0, 0, 0, 0]);
    const [constantRe, constantIm] = transform([1, 1, 1, 1]);
    expectBins(constantRe, [4, 0, 0, 0]);
    expectBins(constantIm, [0, 0, 0, 0]);
  });

  it('gives, for 1, 2, 3 and 4, the bins 10, -2+2i, -2 and -2-2i', () => {
    // X[k] is the sum of x[n] * (-i)^(n*k) for four samples: X[1] = 1 - 2i - 3 + 4i = -2 + 2i,
    // X[2] = 1 - 2 + 3 - 4 = -2, X[3] = 1 + 2i - 3 - 4i = -2 - 2i.
    const [re, im] = transform([1, 2, 3, 4]);
    expectBins(re, [10, -2, -2, -2]);
    expectBins(im, [0, 2, 0, -2]);
  });

  it('gives, for the ramp 0 to 7, the closed form -4 + 4i cot(pi k / 8) in each bin', () => {
    // The sum of n * z^n for z = exp(-2 pi i k / N) is N / (z - 1) = -N/2 + i N/2 cot(pi k / N), and
    // the cotangents of pi/8 and 3 pi/8 are 1 + sqrt(2) and sqrt(2) - 1.
    const [re, im] = transform([0, 1, 2, 3, 4, 5, 6, 7]);
    const cot1 = 1 + Math.SQRT2;
    const cot3 = Math.SQRT2 - 1;
    expectBins(re, [28, -4, -4, -4, -4, -4, -4, -4]);
    expectBins(im, [0, 4 * cot1, 4, 4 * cot3, 0, -4 * cot3, -4, -4 * cot1]);
  });

  it('puts a cosine of two turns over eight samples into the bins 2 and 6, half each', () => {
    const cosine = Array.from({ length: 8 }, (_, index) => Math.cos((2 * Math.PI * 2 * index) / 8));
    const [re, im] = transform(cosine);
    expectBins(re, [0, 0, 4, 0, 0, 0, 4, 0]);
    expectBins(im, [0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('is inverted by the transform with its sign turned, up to the size of the transform', () => {
    // The inverse of 10, -2+2i, -2 and -2-2i is four times 1, 2, 3 and 4: the caller divides by 4.
    const re = Float64Array.from([10, -2, -2, -2]);
    const im = Float64Array.from([0, 2, 0, -2]);
    fft(re, im, true);
    expectBins([...re], [4, 8, 12, 16]);
    expectBins([...im], [0, 0, 0, 0]);
  });
});

describe('the size of a transform', () => {
  it.each([
    { value: 1, size: 1 },
    { value: 2, size: 2 },
    { value: 3, size: 4 },
    { value: 5, size: 8 },
    { value: 8, size: 8 },
    // A second of the microphone's audio, against a second and a half of delays: 16,000 samples
    // and 23,999 more.
    { value: 39_999, size: 65_536 },
  ])('is $size for $value samples', ({ value, size }) => {
    expect(nextPowerOfTwo(value)).toBe(size);
  });
});
