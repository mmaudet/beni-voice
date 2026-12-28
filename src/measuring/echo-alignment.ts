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
  /** The root mean square of what is left of the block once the echo is taken out. */
  readonly leftRms: number;
}

/** What a block of the microphone left behind: sums, which hold none of its audio. */
interface Block {
  readonly samples: number;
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
 */
export class EchoSums {
  readonly lags: number;
  readonly #blocks: Block[] = [];

  constructor(lags: number) {
    this.lags = lags;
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
    this.#blocks.push({ samples, energy, cross, sentEnergy });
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
   * once the echo is taken out. Nothing is taken out of a block when no echo was found, so that
   * what is left is the microphone's whole.
   */
  levelsLeft(echo: Echo): BlockLevels[] {
    return this.#blocks.map((block) => {
      const micRms = Math.sqrt(block.energy / block.samples);
      if (!echo.found) {
        return { samples: block.samples, micRms, leftRms: micRms };
      }
      const cross = block.cross[echo.lag] ?? 0;
      const sentEnergy = block.sentEnergy[echo.lag] ?? 0;
      const left = block.energy - 2 * echo.scale * cross + echo.scale * echo.scale * sentEnergy;
      return {
        samples: block.samples,
        micRms,
        leftRms: Math.sqrt(Math.max(0, left) / block.samples),
      };
    });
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

function nextPowerOfTwo(value: number): number {
  let size = 1;
  while (size < value) {
    size *= 2;
  }
  return size;
}

/** The cosines and the sines of the turns that a transform of a size multiplies by, by size. */
const TWIDDLES = new Map<number, { readonly cos: Float64Array; readonly sin: Float64Array }>();

function findTwiddles(size: number): { readonly cos: Float64Array; readonly sin: Float64Array } {
  const known = TWIDDLES.get(size);
  if (known !== undefined) {
    return known;
  }
  const cos = new Float64Array(size / 2);
  const sin = new Float64Array(size / 2);
  for (let index = 0; index < size / 2; index += 1) {
    cos[index] = Math.cos((2 * Math.PI * index) / size);
    sin[index] = Math.sin((2 * Math.PI * index) / size);
  }
  const made = { cos, sin };
  TWIDDLES.set(size, made);
  return made;
}

/**
 * The discrete Fourier transform of the complex numbers that the two arrays hold, in place, whose
 * size is a power of two: the inverse transform, which the caller divides by the size, if inverse.
 */
function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const size = re.length;
  for (let index = 1, other = 0; index < size; index += 1) {
    let bit = size >> 1;
    for (; (other & bit) !== 0; bit >>= 1) {
      other ^= bit;
    }
    other ^= bit;
    if (index < other) {
      [re[index], re[other]] = [re[other] ?? 0, re[index] ?? 0];
      [im[index], im[other]] = [im[other] ?? 0, im[index] ?? 0];
    }
  }
  const { cos, sin } = findTwiddles(size);
  const direction = inverse ? 1 : -1;
  for (let length = 2; length <= size; length *= 2) {
    const half = length / 2;
    const step = size / length;
    for (let start = 0; start < size; start += length) {
      for (let offset = 0; offset < half; offset += 1) {
        const wRe = cos[offset * step] ?? 0;
        const wIm = direction * (sin[offset * step] ?? 0);
        const evenAt = start + offset;
        const oddAt = evenAt + half;
        const oddRe = (re[oddAt] ?? 0) * wRe - (im[oddAt] ?? 0) * wIm;
        const oddIm = (re[oddAt] ?? 0) * wIm + (im[oddAt] ?? 0) * wRe;
        re[oddAt] = (re[evenAt] ?? 0) - oddRe;
        im[oddAt] = (im[evenAt] ?? 0) - oddIm;
        re[evenAt] = (re[evenAt] ?? 0) + oddRe;
        im[evenAt] = (im[evenAt] ?? 0) + oddIm;
      }
    }
  }
}
