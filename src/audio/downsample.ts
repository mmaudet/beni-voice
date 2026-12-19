import { type AudioFrame, FRAME_SAMPLES } from './frames.ts';

/** The rate of the robot's microphone, as nebi-cockpit's intercom streams it, in hertz. */
const INPUT_RATE = 48_000;

/** How many of the robot's samples make one of the Mac's: 48 kHz down to 16 kHz. */
const FACTOR = 3;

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
  const cutoff = CUTOFF_HZ / INPUT_RATE;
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
 * out what 16 kHz cannot hold, then keeps one sample in three. The part of a frame that has come
 * waits for the rest, and flush hands it out, padded with zeros.
 */
export class MicrophoneDownsampler {
  /** The robot's last samples, which the next ones are filtered with. */
  #history = new Float64Array(TAPS - 1);
  /** How many of the robot's samples come before the next one that is kept. */
  #skip = 0;
  #frame = new Int16Array(FRAME_SAMPLES);
  #filled = 0;

  /** Returns the frames that the PCM completes, in order; none when it completes none. */
  push(pcm: Uint8Array): AudioFrame[] {
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const count = Math.floor(pcm.byteLength / 2);
    // The history, then the new samples: the filter reads the TAPS samples that end at each one.
    const samples = new Float64Array(TAPS - 1 + count);
    samples.set(this.#history);
    for (let index = 0; index < count; index += 1) {
      samples[TAPS - 1 + index] = view.getInt16(index * 2, true);
    }
    const frames: AudioFrame[] = [];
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
      this.#frame[this.#filled] = Math.max(-32_768, Math.min(32_767, Math.round(filtered)));
      this.#filled += 1;
      if (this.#filled === FRAME_SAMPLES) {
        frames.push(this.#frame);
        this.#frame = new Int16Array(FRAME_SAMPLES);
        this.#filled = 0;
      }
    }
    this.#history = samples.slice(count);
    return frames;
  }

  /** Hands out the frame under way, padded with zeros; none when no part of one has come. */
  flush(): AudioFrame[] {
    if (this.#filled === 0) {
      return [];
    }
    const frame = this.#frame;
    this.#frame = new Int16Array(FRAME_SAMPLES);
    this.#filled = 0;
    return [frame];
  }
}
