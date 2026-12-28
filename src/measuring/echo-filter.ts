// A short filter on the audio that Beni sends to the robot, around the delay at which it best matches
// the robot's microphone: what the microphone hears of it may be the echo of a single delay and scale,
// or that of a few delays at once, as a speaker and a room make it. The taps of the filter lie one
// sample apart, and the microphone's sample at a position is modelled as the sum of the taps, each
// times the sent sample that its delay puts at the position. The best taps are those that leave the
// least energy of the microphone, which a set of linear equations gives, whose sums are those of the
// sent audio over the positions of each block of the microphone and of what the block shares with it.
//
// Positions are samples of the microphone's audio, counted on its own axis, as echo-alignment.ts
// counts them. Nothing of the microphone's audio is read here: only the sums that a block leaves.

/** The sent audio as the filter reads it: its sample at a position, which is 0 outside the audio. */
export interface SentSamples {
  at(position: number): number;
}

/** Where the taps of a filter lie among the delays: one at each delay from `firstLag`, `taps` of them. */
export interface FilterPlace {
  readonly firstLag: number;
  readonly taps: number;
}

/**
 * Places a filter of `2 * halfWidth + 1` taps around a delay, among the delays from 0 to `lags` - 1:
 * the taps are kept inside them, so that a delay near either end gets a filter that is not centred
 * on it, and fewer delays than taps are all taken.
 */
export function placeFilter(lag: number, halfWidth: number, lags: number): FilterPlace {
  const taps = Math.min(2 * halfWidth + 1, lags);
  const firstLag = Math.min(Math.max(lag - halfWidth, 0), lags - taps);
  return { firstLag, taps };
}

/**
 * The sent audio, delayed by each tap of the filter, over the `samples` positions of a block that
 * begins at `position`: for each pair of taps, the sum over the positions of the products of the
 * audio that the two put at them. The matrix is `taps` by `taps`, row after row, and symmetric.
 *
 * The audio that tap k puts at the block's n-th position is the sent sample at `position` + n -
 * `firstLag` - k: so that every tap reads one stretch of audio, shifted by a sample from the next
 * tap's. The first row is summed as it is, and each product sum after it is the one before it, one
 * tap earlier on both sides, less the position that the block no longer holds and plus the one that
 * it holds now: the cost is a few operations for each entry after the first row.
 */
export function gramOfBlock(
  sent: SentSamples,
  { firstLag, taps }: FilterPlace,
  position: number,
  samples: number,
): Float64Array {
  // The sent samples that the block's positions meet through the taps, from the one that the last
  // tap puts at the block's first position to the one that the first tap puts at its last.
  const reach = samples + taps - 1;
  const start = position - firstLag - (taps - 1);
  const audio = new Float64Array(reach);
  for (let index = 0; index < reach; index += 1) {
    audio[index] = sent.at(start + index);
  }
  // sums[a * taps + b] is the sum over the block of the audio shifted by a times the audio shifted by
  // b, for b >= a: tap k is the shift taps - 1 - k.
  const sums = new Float64Array(taps * taps);
  for (let shift = 0; shift < taps; shift += 1) {
    let sum = 0;
    for (let n = 0; n < samples; n += 1) {
      sum += (audio[n] ?? 0) * (audio[n + shift] ?? 0);
    }
    sums[shift] = sum;
  }
  for (let a = 1; a < taps; a += 1) {
    for (let b = a; b < taps; b += 1) {
      sums[a * taps + b] =
        (sums[(a - 1) * taps + (b - 1)] ?? 0) -
        (audio[a - 1] ?? 0) * (audio[b - 1] ?? 0) +
        (audio[samples + a - 1] ?? 0) * (audio[samples + b - 1] ?? 0);
    }
  }
  const gram = new Float64Array(taps * taps);
  for (let k = 0; k < taps; k += 1) {
    for (let l = 0; l < taps; l += 1) {
      const a = taps - 1 - k;
      const b = taps - 1 - l;
      gram[k * taps + l] = sums[a <= b ? a * taps + b : b * taps + a] ?? 0;
    }
  }
  return gram;
}

/**
 * How much of its diagonal the sums are made firmer by before they are solved: the sent audio is
 * low-passed, so that the delays one sample apart carry nearly the same audio, and the equations are
 * all but singular in the directions that carry none. A millionth of the mean of the diagonal keeps
 * the taps from growing where nothing is heard, and leaves what is heard whole.
 */
const RIDGE = 1e-6;

/**
 * The taps that leave the least energy of the microphone: the solution of the equations that the sums
 * of the sent audio over all the blocks (`gram`, `taps` by `taps`) and of what the blocks share with
 * it, for each tap (`target`), give. Null when the sent audio has no energy to match the microphone
 * with, or when the sums are no sums of audio and the equations have no solution.
 */
export function solveFilter(
  gram: Float64Array,
  taps: number,
  target: Float64Array,
): Float64Array | null {
  let trace = 0;
  for (let k = 0; k < taps; k += 1) {
    trace += gram[k * taps + k] ?? 0;
  }
  if (!(trace > 0)) {
    return null;
  }
  const ridge = (RIDGE * trace) / taps;
  // The Cholesky factor of the sums, which are symmetric and, made firmer, positive: lower
  // triangular, with factor * transposed factor equal to them.
  const factor = new Float64Array(taps * taps);
  for (let row = 0; row < taps; row += 1) {
    for (let column = 0; column <= row; column += 1) {
      let sum = (gram[row * taps + column] ?? 0) + (row === column ? ridge : 0);
      for (let k = 0; k < column; k += 1) {
        sum -= (factor[row * taps + k] ?? 0) * (factor[column * taps + k] ?? 0);
      }
      if (row === column) {
        if (!(sum > 0)) {
          return null;
        }
        factor[row * taps + row] = Math.sqrt(sum);
      } else {
        factor[row * taps + column] = sum / (factor[column * taps + column] ?? 1);
      }
    }
  }
  const forward = new Float64Array(taps);
  for (let row = 0; row < taps; row += 1) {
    let sum = target[row] ?? 0;
    for (let k = 0; k < row; k += 1) {
      sum -= (factor[row * taps + k] ?? 0) * (forward[k] ?? 0);
    }
    forward[row] = sum / (factor[row * taps + row] ?? 1);
  }
  const solution = new Float64Array(taps);
  for (let row = taps - 1; row >= 0; row -= 1) {
    let sum = forward[row] ?? 0;
    for (let k = row + 1; k < taps; k += 1) {
      sum -= (factor[k * taps + row] ?? 0) * (solution[k] ?? 0);
    }
    solution[row] = sum / (factor[row * taps + row] ?? 1);
  }
  return solution;
}

/**
 * The energy that the taps leave of a block of the microphone whose energy is `energy`: what the
 * block holds, less twice what the taps take out of it (`target`, what the block shares with the
 * sent audio at each tap), plus what the taps put in of their own (`gram`, the sent audio over the
 * block's positions). Never less than none, as rounding may put it a hair under.
 */
export function energyLeft(
  energy: number,
  taps: Float64Array,
  target: Float64Array,
  gram: Float64Array,
): number {
  const count = taps.length;
  let taken = 0;
  let put = 0;
  for (let k = 0; k < count; k += 1) {
    taken += (taps[k] ?? 0) * (target[k] ?? 0);
    let row = 0;
    for (let l = 0; l < count; l += 1) {
      row += (gram[k * count + l] ?? 0) * (taps[l] ?? 0);
    }
    put += (taps[k] ?? 0) * row;
  }
  return Math.max(0, energy - 2 * taken + put);
}
