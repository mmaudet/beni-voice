import { type AudioFrame, FrameCutter, MICROPHONE_SAMPLE_RATE } from './frames.ts';
import { INTERCOM_SAMPLE_RATE } from './intercom-frames.ts';

const BYTES_PER_SAMPLE = 2;

/** How many of the robot's samples make one of the Mac's: 3, from 48 kHz down to 16 kHz. */
const FACTOR = INTERCOM_SAMPLE_RATE / MICROPHONE_SAMPLE_RATE;

/**
 * Where the low-pass filter starts to cut, under the 8 kHz that 16 kHz audio can hold, so that
 * nothing above it folds back among the voice's frequencies, which reach about 4 kHz.
 */
const CUTOFF_HZ = 6_000;

/**
 * The filter's length, in samples of the robot's microphone: with a Blackman window, it lets
 * through less than a ten-thousandth of a tone from about 9 kHz up, and delays the audio by 47
 * samples, under a millisecond.
 */
const TAPS = 95;

/** The low-pass filter: a windowed sinc, of unit gain for a constant signal. */
const FILTER = makeLowPassFilter();

function makeLowPassFilter(): Float64Array {
  const taps = new Float64Array(TAPS);
  const center = (TAPS - 1) / 2;
  const cutoff = CUTOFF_HZ / INTERCOM_SAMPLE_RATE;
  for (let index = 0; index < TAPS; index += 1) {
    const offset = index - center;
    const sinc =
      offset === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * offset) / (Math.PI * offset);
    const blackman =
      0.42 -
      0.5 * Math.cos((2 * Math.PI * index) / (TAPS - 1)) +
      0.08 * Math.cos((4 * Math.PI * index) / (TAPS - 1));
    taps[index] = sinc * blackman;
  }
  const gain = taps.reduce((sum, tap) => sum + tap, 0);
  return taps.map((tap) => tap / gain);
}

/**
 * Turns the robot's microphone, 48 kHz mono 16-bit PCM in whatever chunks the intercom gives, into
 * the frames that the Mac's microphone gives: 512 samples of 16 kHz, whole and in order. It filters
 * out what 16 kHz cannot hold, then keeps one sample in three. The part of a sample that a chunk
 * ends in, and the part of a frame that has come, wait for the rest, and flush hands the frame out,
 * padded with zeros.
 */
export class MicrophoneDownsampler {
  /** The robot's last samples, which the next ones are filtered with. */
  #history = new Float64Array(TAPS - 1);
  /** How many of the robot's samples come before the next one that is kept. */
  #skip = 0;
  /** The first byte of a sample that the last chunk ended in, for the next chunk to complete. */
  #halfSample: Uint8Array = new Uint8Array(0);
  /** Cuts the samples that are kept into the Mac's frames, and pads the last one. */
  readonly #cutter = new FrameCutter();

  /** Returns the frames that the PCM completes, in order; none when it completes none. */
  push(pcm: Uint8Array): AudioFrame[] {
    const bytes = new Uint8Array(this.#halfSample.length + pcm.length);
    bytes.set(this.#halfSample);
    bytes.set(pcm, this.#halfSample.length);
    const count = Math.floor(bytes.length / BYTES_PER_SAMPLE);
    this.#halfSample = bytes.slice(count * BYTES_PER_SAMPLE);
    const view = new DataView(bytes.buffer);
    // The history, then the new samples: the filter reads the TAPS samples that end at each one.
    const samples = new Float64Array(TAPS - 1 + count);
    samples.set(this.#history);
    for (let index = 0; index < count; index += 1) {
      samples[TAPS - 1 + index] = view.getInt16(index * BYTES_PER_SAMPLE, true);
    }
    const kept = new DataView(new ArrayBuffer(Math.ceil(count / FACTOR) * BYTES_PER_SAMPLE));
    let keptCount = 0;
    for (let index = 0; index < count; index += 1) {
      if (this.#skip > 0) {
        this.#skip -= 1;
        continue;
      }
      this.#skip = FACTOR - 1;
      let filtered = 0;
      for (let tap = 0; tap < TAPS; tap += 1) {
        filtered += (FILTER[tap] ?? 0) * (samples[index + tap] ?? 0);
      }
      const sample = Math.max(-32_768, Math.min(32_767, Math.round(filtered)));
      kept.setInt16(keptCount * BYTES_PER_SAMPLE, sample, true);
      keptCount += 1;
    }
    this.#history = samples.slice(count);
    return this.#cutter.push(new Uint8Array(kept.buffer, 0, keptCount * BYTES_PER_SAMPLE));
  }

  /**
   * Hands out the frame under way, padded with zeros; none when no part of one has come. A last
   * byte that is no whole sample is dropped.
   */
  flush(): AudioFrame[] {
    this.#halfSample = new Uint8Array(0);
    return this.#cutter.flush();
  }
}
