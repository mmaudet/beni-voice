import { describe, expect, it } from 'vitest';

import { energyLeft, gramOfBlock, placeFilter, solveFilter } from './echo-filter.ts';

// A short filter on the sent audio, around the delay at which it best matches the microphone: its
// taps are one sample apart, from `firstLag` on, and the microphone's sample at a position is
// modelled as the sum of the taps, each times the sent sample that its delay puts at the position.
// The worked examples are small enough to work out by hand.

/** Sent audio of the worked examples: the sample at a position, which is 0 outside what is listed. */
function makeSent(samples: readonly number[], origin = 0): { at(position: number): number } {
  return { at: (position) => samples[position - origin] ?? 0 };
}

describe('where the taps of a filter lie', () => {
  it.each([
    // A filter of 2 x 32 + 1 = 65 taps, around a delay of 5,664 samples (354 ms): it reaches 32
    // samples, 2 ms, to each side.
    { lag: 5_664, halfWidth: 32, lags: 24_000, firstLag: 5_632, taps: 65 },
    // Near the start of the delays, the taps do not go under 0: the filter begins at 0.
    { lag: 10, halfWidth: 32, lags: 24_000, firstLag: 0, taps: 65 },
    // Near the end, they do not go past the last delay: the filter ends there.
    { lag: 23_990, halfWidth: 32, lags: 24_000, firstLag: 23_935, taps: 65 },
    // A filter of three taps, at the delay and the one on each side of it.
    { lag: 5, halfWidth: 1, lags: 8, firstLag: 4, taps: 3 },
    // No half width: the delay alone, which is the single delay and scale.
    { lag: 5, halfWidth: 0, lags: 8, firstLag: 5, taps: 1 },
    // Fewer delays than the filter has taps: it takes them all.
    { lag: 1, halfWidth: 32, lags: 3, firstLag: 0, taps: 3 },
  ])(
    'are $taps from the delay $firstLag on, for a delay of $lag, a half width of $halfWidth and $lags delays',
    ({ lag, halfWidth, lags, firstLag, taps }) => {
      expect(placeFilter(lag, halfWidth, lags)).toEqual({ firstLag, taps });
    },
  );
});

describe('the sent audio, delayed by each tap of a filter, over the positions of a block', () => {
  it('has for each pair of taps the sum of the products of the audio that they put at the positions', () => {
    // Sent audio 1, 2, 3 and 4 at positions 0 to 3. A block of 3 positions from position 2 on, and
    // taps at the delays 0, 1 and 2, put at its positions 2, 3 and 4:
    // - the delay 0: 3, 4 and 0, as nothing is sent at position 4;
    // - the delay 1: 2, 3 and 4;
    // - the delay 2: 1, 2 and 3.
    const sent = makeSent([1, 2, 3, 4]);

    const gram = gramOfBlock(sent, { firstLag: 0, taps: 3 }, 2, 3);

    // The products, by hand: 3*3 + 4*4 + 0 = 25, 3*2 + 4*3 + 0*4 = 18, 3*1 + 4*2 + 0*3 = 11,
    // 2*2 + 3*3 + 4*4 = 29, 2*1 + 3*2 + 4*3 = 20 and 1*1 + 2*2 + 3*3 = 14.
    expect([...gram]).toEqual([25, 18, 11, 18, 29, 20, 11, 20, 14]);
  });

  it('begins at the first delay of the filter, not at the delay 0', () => {
    // The same audio and block, taps at the delays 1 and 2: those of the example above.
    const sent = makeSent([1, 2, 3, 4]);

    const gram = gramOfBlock(sent, { firstLag: 1, taps: 2 }, 2, 3);

    expect([...gram]).toEqual([29, 20, 20, 14]);
  });

  it('is what its definition says, for taps over a stretch of audio that no pattern repeats', () => {
    // 40 samples of a chirp, a block of 25 positions and 7 taps, from the delay 3: each entry is
    // worked out from the definition, the sum over the block's positions of the products of the
    // audio that two taps put at them.
    const samples = Array.from({ length: 40 }, (_, index) =>
      Math.round(100 * Math.sin(index * index * 0.05) + 30 * Math.cos(index * 0.9)),
    );
    const sent = makeSent(samples);
    const taps = 7;
    const firstLag = 3;
    const position = 12;
    const length = 25;

    const gram = gramOfBlock(sent, { firstLag, taps }, position, length);

    for (let k = 0; k < taps; k += 1) {
      for (let l = 0; l < taps; l += 1) {
        let sum = 0;
        for (let n = 0; n < length; n += 1) {
          sum += sent.at(position + n - firstLag - k) * sent.at(position + n - firstLag - l);
        }
        expect(gram[k * taps + l]).toBeCloseTo(sum, 6);
      }
    }
  });
});

describe('the taps that match the microphone best', () => {
  it('are the solution of the equations that the sent audio and what the microphone shares with it give', () => {
    // The equations 4 a + 2 b = 2 and 2 a + 3 b = 1: the determinant is 12 - 4 = 8, and the
    // solution (3 * 2 - 2 * 1) / 8 = 0.5 and (-2 * 2 + 4 * 1) / 8 = 0.
    const taps = solveFilter(Float64Array.of(4, 2, 2, 3), 2, Float64Array.of(2, 1));

    expect(taps).not.toBeNull();
    expect(taps?.[0]).toBeCloseTo(0.5, 5);
    expect(taps?.[1]).toBeCloseTo(0, 5);
  });

  it('are none when the sent audio has no energy to match the microphone with', () => {
    expect(solveFilter(Float64Array.of(0, 0, 0, 0), 2, Float64Array.of(0, 0))).toBeNull();
  });

  it('are none when the sums are those of no audio: two stretches share at most the root of the product of their energies', () => {
    // Two stretches of audio of an energy of 1 each share 1 at most, so that a product of 2 between
    // them is the sum of no audio, and the equations have no solution.
    expect(solveFilter(Float64Array.of(1, 2, 2, 1), 2, Float64Array.of(1, 1))).toBeNull();
  });
});

describe('the energy that a filter leaves of a block of the microphone', () => {
  it('is the block’s energy, less what the taps take out of it', () => {
    // A block of energy 10, which shares 2 and 1 with the sent audio delayed by the two taps, whose
    // own energies and products are 4, 2 and 3; taps of 0.5 and 0. It takes out 2 * (0.5 * 2 + 0 * 1)
    // = 2 and puts back 0.5 * 4 * 0.5 = 1: 10 - 2 + 1 = 9 is left.
    const left = energyLeft(
      10,
      Float64Array.of(0.5, 0),
      Float64Array.of(2, 1),
      Float64Array.of(4, 2, 2, 3),
    );

    expect(left).toBeCloseTo(9, 9);
  });

  it('is none when the taps explain the block whole, and never less than none', () => {
    // A block of energy 1 that one tap of 1 explains: 1 - 2 + 1 = 0. A rounding that puts the sum
    // under 0 leaves 0.
    expect(energyLeft(1, Float64Array.of(1), Float64Array.of(1), Float64Array.of(1))).toBe(0);
    expect(
      energyLeft(0.999_999_9, Float64Array.of(1), Float64Array.of(1), Float64Array.of(1)),
    ).toBe(0);
  });
});
