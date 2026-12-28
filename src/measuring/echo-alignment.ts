import { energyLeft, gramOfBlock, placeFilter, solveFilter } from './echo-filter.ts';
import { fft, nextPowerOfTwo } from './fft.ts';

// What is left of the audio that Beni sends to the robot, in what the robot's microphone hears of
// it, worked out from sums and nothing else of the microphone: for each delay, how much the sent
// audio, delayed by it, has in common with the microphone, and how much energy the delayed audio
// has. The microphone's audio comes in blocks, as a second of it does, and a block leaves two sums
// for each delay and its own energy behind, and nothing of the audio itself.
//
// Every position is a sample of the microphone's audio, counted on the microphone's own axis. The
// sent audio is brought to the microphone's rate, and laid out on that axis from the position at
// which its first sample went: a sample that went at a position, and is heard `lag` samples later,
// is the microphone's sample at the position plus the lag.

/**
 * How much of the microphone's energy the delayed, scaled audio must explain to be taken for the
 * echo of what was sent: 1%. Sounds that have nothing to do with each other explain a few ten
 * thousandths of it at the best of 16,000 delays, for a second of audio of a voice: a hundred times
 * less.
 */
export const MIN_ECHO_SHARE = 0.01;

/** Samples, as a list of numbers or a typed array holds them. */
export type Samples = readonly number[] | Int16Array | Float64Array;

/**
 * Beni's own audio, at the microphone's rate, laid out on the microphone's axis from the position at
 * which its first sample went, one sample after the other. It is Beni's own, as the cue's is, and
 * is not the microphone's.
 */
export class SentAudio {
  /** The position, on the microphone's axis, at which the first sample went. */
  readonly origin: number;
  #samples = new Float64Array(4_096);
  /** The energy of the first k samples, at index k: so that any stretch's is a difference. */
  #energyBefore = new Float64Array(4_097);
  #length = 0;

  constructor(origin: number) {
    this.origin = origin;
  }

  get length(): number {
    return this.#length;
  }

  /** Adds the samples, which go on from the last one that was added. */
  append(samples: Samples): void {
    this.#reserve(this.#length + samples.length);
    for (const sample of samples) {
      this.#samples[this.#length] = sample;
      this.#energyBefore[this.#length + 1] =
        (this.#energyBefore[this.#length] ?? 0) + sample * sample;
      this.#length += 1;
    }
  }

  /** The sample at a position of the microphone's axis, which is 0 outside the audio. */
  at(position: number): number {
    const index = position - this.origin;
    return index < 0 || index >= this.#length ? 0 : (this.#samples[index] ?? 0);
  }

  /** The energy, the sum of the squares, of the samples at the positions from `from` to `to`, not included. */
  energyBetween(from: number, to: number): number {
    const first = Math.min(Math.max(from - this.origin, 0), this.#length);
    const end = Math.min(Math.max(to - this.origin, 0), this.#length);
    return end <= first ? 0 : (this.#energyBefore[end] ?? 0) - (this.#energyBefore[first] ?? 0);
  }

  #reserve(length: number): void {
    if (length <= this.#samples.length) {
      return;
    }
    let capacity = this.#samples.length;
    while (capacity < length) {
      capacity *= 2;
    }
    const samples = new Float64Array(capacity);
    samples.set(this.#samples.subarray(0, this.#length));
    const energyBefore = new Float64Array(capacity + 1);
    energyBefore.set(this.#energyBefore.subarray(0, this.#length + 1));
    this.#samples = samples;
    this.#energyBefore = energyBefore;
  }
}

/** The echo that the sums found, or the best that they found when it is none. */
export type Echo =
  | {
      readonly found: true;
      /** The delay, in samples of the microphone's audio, at which the sent audio best matches it. */
      readonly lag: number;
      /** What the delayed audio is multiplied by to match the microphone: 0.6 for an echo at 0.6. */
      readonly scale: number;
      /** The share of the microphone's energy that the delayed, scaled audio explains, from 0 to 1. */
      readonly share: number;
    }
  | { readonly found: false; readonly share: number };

/** The level of a block of the microphone, and the level of what is left of it, as amplitudes. */
export interface BlockLevels {
  /** How many samples the block holds. */
  readonly samples: number;
  /** The root mean square of the block's samples. */
  readonly micRms: number;
  /** The root mean square of what is left of the block once the delayed, scaled audio is taken out. */
  readonly leftRms: number;
  /**
   * The root mean square of what is left of the block once the output of the short filter on the sent
   * audio, around that delay, is taken out. It is `leftRms` when the filter has no tap but the delay.
   */
  readonly filteredRms: number;
}

/**
 * The levels of the blocks over all of them: each root mean square is the root of the mean of the
 * blocks' energies, which a block of more samples weighs more in.
 */
export function combineLevels(blocks: readonly BlockLevels[]): BlockLevels {
  const samples = blocks.reduce((sum, block) => sum + block.samples, 0);
  const rootMeanSquare = (pick: (block: BlockLevels) => number): number =>
    samples === 0
      ? 0
      : Math.sqrt(
          blocks.reduce((sum, block) => sum + pick(block) * pick(block) * block.samples, 0) /
            samples,
        );
  return {
    samples,
    micRms: rootMeanSquare((block) => block.micRms),
    leftRms: rootMeanSquare((block) => block.leftRms),
    filteredRms: rootMeanSquare((block) => block.filteredRms),
  };
}

/** What a block of the microphone left behind: sums, which hold none of its audio. */
interface Block {
  readonly samples: number;
  /** Where the block begins, on the microphone's axis. */
  readonly position: number;
  /** The sent audio that the block was summed against: shared by all the blocks, and not copied. */
  readonly sent: SentAudio;
  /** The energy of the block: the sum of the squares of its samples. */
  readonly energy: number;
  /** For each delay, the sum of the products of the block's samples and the sent audio delayed by it. */
  readonly cross: Float64Array;
  /** For each delay, the energy of the sent audio delayed by it, over the block's positions. */
  readonly sentEnergy: Float64Array;
}

/**
 * The sums of the blocks of the microphone against the sent audio, for the delays from 0 to
 * `lags` - 1 samples. A delay explains the share of the microphone's energy that the sent audio,
 * delayed by it and scaled to match, can take out; the best delay is the one that explains most,
 * and the scale is the one that explains most at that delay.
 *
 * Besides that single delay and scale, a short filter on the sent audio, of `filterHalfWidth` taps to
 * each side of the best delay, is fitted over all the blocks together, from the sums that they left
 * and the sent audio, which is held for the run: the microphone's audio is not needed again. With no
 * half width, the filter is the best delay alone.
 */
export class EchoSums {
  readonly lags: number;
  readonly #filterHalfWidth: number;
  readonly #blocks: Block[] = [];

  constructor(lags: number, filterHalfWidth = 0) {
    this.lags = lags;
    this.#filterHalfWidth = filterHalfWidth;
  }

  /**
   * Adds a block of the microphone, which begins at `position`, with what is sent of the audio by
   * now. The block is correlated with the sent audio by Fourier transforms, in one pass, so that a
   * block of a second is worked out against a second of delays in a few milliseconds.
   */
  addBlock(sent: SentAudio, position: number, microphone: Samples): void {
    const samples = microphone.length;
    if (samples === 0) {
      return;
    }
    let energy = 0;
    for (let index = 0; index < samples; index += 1) {
      const sample = microphone[index] ?? 0;
      energy += sample * sample;
    }
    const sentEnergy = new Float64Array(this.lags);
    for (let lag = 0; lag < this.lags; lag += 1) {
      sentEnergy[lag] = sent.energyBetween(position - lag, position + samples - lag);
    }
    const cross = this.#correlate(sent, position, microphone);
    this.#blocks.push({ samples, position, sent, energy, cross, sentEnergy });
  }

  /** The echo that the blocks so far hold: the delay and the scale that take most out of them. */
  find(): Echo {
    const totalEnergy = this.#blocks.reduce((sum, block) => sum + block.energy, 0);
    let best: { lag: number; scale: number; explained: number } | null = null;
    for (let lag = 0; lag < this.lags; lag += 1) {
      let cross = 0;
      let sentEnergy = 0;
      for (const block of this.#blocks) {
        cross += block.cross[lag] ?? 0;
        sentEnergy += block.sentEnergy[lag] ?? 0;
      }
      if (sentEnergy <= 0) {
        continue;
      }
      const explained = (cross * cross) / sentEnergy;
      if (best === null || explained > best.explained) {
        best = { lag, scale: cross / sentEnergy, explained };
      }
    }
    if (best === null || totalEnergy <= 0) {
      return { found: false, share: 0 };
    }
    const share = Math.min(best.explained / totalEnergy, 1);
    return share >= MIN_ECHO_SHARE
      ? { found: true, lag: best.lag, scale: best.scale, share }
      : { found: false, share };
  }

  /**
   * The level of each block, in the order that they were added, and the level of what is left of it
   * once the echo is taken out, by the delay and the scale alone and by the short filter around the
   * delay. Nothing is taken out of a block when no echo was found, so that what is left is the
   * microphone's whole.
   */
  levelsLeft(echo: Echo): BlockLevels[] {
    const filtered = echo.found ? this.#energiesLeftByTheFilter(echo.lag) : null;
    return this.#blocks.map((block, index) => {
      const micRms = Math.sqrt(block.energy / block.samples);
      if (!echo.found) {
        return { samples: block.samples, micRms, leftRms: micRms, filteredRms: micRms };
      }
      const cross = block.cross[echo.lag] ?? 0;
      const sentEnergy = block.sentEnergy[echo.lag] ?? 0;
      const left = block.energy - 2 * echo.scale * cross + echo.scale * echo.scale * sentEnergy;
      const leftRms = Math.sqrt(Math.max(0, left) / block.samples);
      const filteredEnergy = filtered?.[index];
      return {
        samples: block.samples,
        micRms,
        leftRms,
        // A filter that has no solution leaves what the delay and the scale leave.
        filteredRms:
          filteredEnergy === undefined ? leftRms : Math.sqrt(filteredEnergy / block.samples),
      };
    });
  }

  /**
   * The energy that the short filter around `lag` leaves of each block, its taps fitted over all the
   * blocks together; null when the sums have no solution.
   */
  #energiesLeftByTheFilter(lag: number): readonly number[] | null {
    const place = placeFilter(lag, this.#filterHalfWidth, this.lags);
    const grams = this.#blocks.map((block) =>
      gramOfBlock(block.sent, place, block.position, block.samples),
    );
    const targets = this.#blocks.map((block) =>
      block.cross.slice(place.firstLag, place.firstLag + place.taps),
    );
    const gram = new Float64Array(place.taps * place.taps);
    const target = new Float64Array(place.taps);
    for (const [index, blockGram] of grams.entries()) {
      for (const [entry, value] of blockGram.entries()) {
        gram[entry] = (gram[entry] ?? 0) + value;
      }
      for (const [tap, value] of (targets[index] ?? new Float64Array(0)).entries()) {
        target[tap] = (target[tap] ?? 0) + value;
      }
    }
    const taps = solveFilter(gram, place.taps, target);
    if (taps === null) {
      return null;
    }
    return this.#blocks.map((block, index) =>
      energyLeft(
        block.energy,
        taps,
        targets[index] ?? new Float64Array(0),
        grams[index] ?? new Float64Array(0),
      ),
    );
  }

  /**
   * For each delay, the sum over the block's samples of the sample times the sent sample that the
   * delay puts at its position. A sample at position p, with the block beginning at `position`,
   * meets the sent audio at p - lag, which is the slice of the sent audio that begins `lags` - 1
   * positions before the block, taken at `lags` - 1 - lag from the block's sample 0: the correlation
   * of the block with that slice, read back to front.
   */
  #correlate(sent: SentAudio, position: number, microphone: Samples): Float64Array {
    const cross = new Float64Array(this.lags);
    const samples = microphone.length;
    const first = position - (this.lags - 1);
    // No sent sample falls on any position that a delay can reach: the sums are 0.
    if (sent.origin + sent.length <= first || sent.origin >= position + samples) {
      return cross;
    }
    const slice = samples + this.lags - 1;
    const size = nextPowerOfTwo(slice);
    const sentRe = new Float64Array(size);
    const sentIm = new Float64Array(size);
    const micRe = new Float64Array(size);
    const micIm = new Float64Array(size);
    for (let index = 0; index < slice; index += 1) {
      sentRe[index] = sent.at(first + index);
    }
    for (let index = 0; index < samples; index += 1) {
      micRe[index] = microphone[index] ?? 0;
    }
    fft(sentRe, sentIm, false);
    fft(micRe, micIm, false);
    // The product of the slice's transform and the conjugate of the block's is the transform of the
    // slice's correlation with the block.
    for (let index = 0; index < size; index += 1) {
      const a = sentRe[index] ?? 0;
      const b = sentIm[index] ?? 0;
      const c = micRe[index] ?? 0;
      const d = micIm[index] ?? 0;
      sentRe[index] = a * c + b * d;
      sentIm[index] = b * c - a * d;
    }
    fft(sentRe, sentIm, true);
    for (let lag = 0; lag < this.lags; lag += 1) {
      cross[lag] = (sentRe[this.lags - 1 - lag] ?? 0) / size;
    }
    return cross;
  }
}
