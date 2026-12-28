import { joinBytes } from './join-bytes.ts';
import { findMonoWavPcm, findWavLayout, isMono16BitPcm, isNoWav } from './wav.ts';

/** The sample rate of nebi-cockpit's intercom, in hertz. */
export const INTERCOM_SAMPLE_RATE = 48_000;

/** How much audio a frame of the intercom holds, in milliseconds. */
export const INTERCOM_FRAME_MS = 20;

const BYTES_PER_SAMPLE = 2;

/** How many samples a frame of the intercom holds: 960. */
export const INTERCOM_FRAME_SAMPLES = (INTERCOM_SAMPLE_RATE * INTERCOM_FRAME_MS) / 1_000;

/** How many bytes a frame of the intercom holds: 1,920, as its samples are mono and 16-bit. */
export const INTERCOM_FRAME_BYTES = INTERCOM_FRAME_SAMPLES * BYTES_PER_SAMPLE;

/**
 * How long before it plays a frame is sent: the robot buffers 100 to 300 ms of audio, and nebi's
 * own speech keeps about four frames ahead (nebi's speaker.py, STREAM_LEAD_S). The end-to-end test
 * of the cue's echo works out where nebi-cockpit's simulator echoes the end of the cue from it, and
 * the measurement of the echo of Beni's own voice tells the first frames, which go all at once to
 * get ahead, from the rest, which go on their schedule.
 */
export const LEAD_MS = 80;

/** A WAV cut into the intercom's frames, or why it could not be. */
export type IntercomAudio =
  | { readonly ok: true; readonly frames: readonly Uint8Array[] }
  | { readonly ok: false; readonly error: string };

/** Why audio that is not 16-bit mono PCM in a WAV cannot be said. */
const NO_MONO_WAV = 'the audio is no 16-bit mono WAV';

/** Why audio with no sample in it cannot be said. */
const NO_SAMPLE = 'the audio holds no sample';

/**
 * Cuts a WAV into the frames that nebi-cockpit's intercom takes: 20 ms of 48 kHz mono 16-bit
 * little-endian samples each. Audio sampled at another rate is resampled first. IntercomFramer cuts
 * a WAV that comes in pieces into the same frames, and the two share what they do with the samples.
 */
export function encodeIntercomFrames(wav: Uint8Array): IntercomAudio {
  const found = findMonoWavPcm(wav);
  if (found === null) {
    return { ok: false, error: NO_MONO_WAV };
  }
  if (found.pcm.length < BYTES_PER_SAMPLE) {
    return { ok: false, error: NO_SAMPLE };
  }
  const samples = resample(decodeSamples(found.pcm), found.sampleRate);
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < samples.length; offset += INTERCOM_FRAME_SAMPLES) {
    frames.push(encodeFrame(samples.subarray(offset, offset + INTERCOM_FRAME_SAMPLES)));
  }
  return { ok: true, frames };
}

/**
 * How far in audio sampled at the rate each sample at the intercom's rate is from the one before, in
 * samples of the audio: 0.5 for audio at 24 kHz, which twice as many samples are made of.
 */
function computeStep(sampleRate: number): number {
  return sampleRate / INTERCOM_SAMPLE_RATE;
}

/**
 * The sample at a position in the audio, which falls between two samples: it is read on a straight
 * line between them. A position past the last sample, which is the one at the index `last`, gets its
 * value, as nothing comes after it.
 */
function interpolate(sampleAt: (index: number) => number, position: number, last: number): number {
  const before = Math.min(Math.floor(position), last);
  const after = Math.min(before + 1, last);
  const weight = position - before;
  return Math.round(sampleAt(before) * (1 - weight) + sampleAt(after) * weight);
}

/** The samples at the intercom's rate, each read on a straight line between those around it. */
function resample(samples: Int16Array, sampleRate: number): Int16Array {
  if (sampleRate === INTERCOM_SAMPLE_RATE) {
    return samples;
  }
  const step = computeStep(sampleRate);
  const resampled = new Int16Array(Math.round(samples.length / step));
  const last = samples.length - 1;
  const sampleAt = (index: number): number => samples[index] ?? 0;
  for (let index = 0; index < resampled.length; index += 1) {
    resampled[index] = interpolate(sampleAt, index * step, last);
  }
  return resampled;
}

/** Reads 16-bit little-endian samples, on any platform; a last byte that is half a sample is left. */
function decodeSamples(pcm: Uint8Array): Int16Array {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samples = new Int16Array(Math.floor(pcm.length / BYTES_PER_SAMPLE));
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getInt16(index * BYTES_PER_SAMPLE, true);
  }
  return samples;
}

/**
 * A frame of the samples, 16-bit little-endian, where the part that they do not fill, for the last
 * frame of the audio, is silence: a new frame is all zeros.
 */
function encodeFrame(samples: ArrayLike<number>): Uint8Array {
  const frame = new Uint8Array(INTERCOM_FRAME_BYTES);
  const view = new DataView(frame.buffer);
  for (let index = 0; index < samples.length; index += 1) {
    view.setInt16(index * BYTES_PER_SAMPLE, samples[index] ?? 0, true);
  }
  return frame;
}

/**
 * How many bytes of a WAV's header the framer reads before it gives up on finding the samples: the
 * headers that voices write are 44 bytes, and a few chunks of information more at most.
 */
const MAX_HEADER_BYTES = 4_096;

/**
 * Cuts a WAV that comes in pieces into the frames that the intercom takes, as encodeIntercomFrames
 * cuts it whole, and gives each frame as soon as its samples have come: the frames are the same
 * whichever way the pieces cut the WAV, at any sample rate. The header is checked as it comes, so
 * that audio that cannot be said is refused with its first piece, not after the rest has come.
 *
 * It carries, from one piece to the next, what the cut needs: the part of a header or a sample that
 * a piece ends in, the samples that the next new sample is read between, and the new samples that do
 * not fill a frame yet. Audio at another rate than the intercom's is read on a straight line between
 * its samples, so that a new sample is made once the sample after its position has come, and the
 * ones past the last sample, once the audio ends, keep its value.
 *
 * Pieces come until the audio ends, which `flush` tells, and none comes after.
 */
export class IntercomFramer {
  /** The first bytes of the WAV, until its header is whole, and null after. */
  #header: Uint8Array | null = new Uint8Array(0);
  /** Why the audio cannot be said, once it is known. */
  #refusal: string | null = null;
  /** How many bytes of samples the data chunk still holds, which a streamed WAV leaves open. */
  #dataLeft = 0;
  /** The audio's sample rate over the intercom's: how far in the audio each new sample is from the last. */
  #step = 1;
  /** The first byte of a sample that the last piece ended in, for the next piece to complete. */
  #halfSample: Uint8Array = new Uint8Array(0);
  /** The audio's samples from #firstKept on, the ones that the next new samples are read between. */
  #samples: number[] = [];
  /** Which of the audio's samples #samples starts at. */
  #firstKept = 0;
  /** How many samples the audio has given so far. */
  #heard = 0;
  /** How many samples at the intercom's rate have been made so far. */
  #made = 0;
  /** The samples at the intercom's rate that do not fill a frame yet. */
  readonly #pending: number[] = [];

  /**
   * Takes the next bytes of the WAV, wherever they cut it, and gives the frames that they complete,
   * which may be none, or why the audio cannot be said.
   */
  push(piece: Uint8Array): IntercomAudio {
    if (this.#refusal !== null) {
      return this.#refuse(this.#refusal);
    }
    let bytes = piece;
    if (this.#header !== null) {
      const header = joinBytes([this.#header, piece]);
      const layout = findWavLayout(header);
      if (layout === null) {
        this.#header = header;
        return header.length > MAX_HEADER_BYTES || isNoWav(header)
          ? this.#refuse(NO_MONO_WAV)
          : { ok: true, frames: [] };
      }
      const { format } = layout;
      if (!isMono16BitPcm(format)) {
        return this.#refuse(NO_MONO_WAV);
      }
      this.#header = null;
      this.#step = computeStep(format.sampleRate);
      this.#dataLeft = layout.dataBytes;
      bytes = header.subarray(layout.dataOffset);
    }
    this.#hear(bytes.subarray(0, Math.min(bytes.length, this.#dataLeft)));
    this.#dataLeft -= Math.min(bytes.length, this.#dataLeft);
    this.#makeSamples(false);
    return { ok: true, frames: this.#cutFrames(false) };
  }

  /**
   * The audio ends: gives the frames that remain, the last one filled with silence where the audio
   * does not fill it, or why the audio cannot be said, as when it holds no sample.
   */
  flush(): IntercomAudio {
    if (this.#refusal !== null) {
      return this.#refuse(this.#refusal);
    }
    if (this.#header !== null) {
      return this.#refuse(NO_MONO_WAV);
    }
    if (this.#heard === 0) {
      return this.#refuse(NO_SAMPLE);
    }
    this.#makeSamples(true);
    return { ok: true, frames: this.#cutFrames(true) };
  }

  #refuse(error: string): IntercomAudio {
    this.#refusal = error;
    return { ok: false, error };
  }

  /** Reads the samples that the bytes complete; a last byte that completes none waits. */
  #hear(bytes: Uint8Array): void {
    const joined = joinBytes([this.#halfSample, bytes]);
    const heard = decodeSamples(joined);
    this.#halfSample = joined.slice(heard.length * BYTES_PER_SAMPLE);
    for (const sample of heard) {
      this.#samples.push(sample);
    }
    this.#heard += heard.length;
  }

  /**
   * Makes the samples at the intercom's rate that the audio allows so far, or, once it has ended,
   * all that remain.
   */
  #makeSamples(hasEnded: boolean): void {
    if (this.#step === 1) {
      // At the intercom's own rate, the audio's samples are the new ones.
      for (const sample of this.#samples) {
        this.#pending.push(sample);
      }
      this.#made += this.#samples.length;
      this.#samples = [];
      this.#firstKept = this.#heard;
      return;
    }
    const last = this.#heard - 1;
    const total = hasEnded ? Math.round(this.#heard / this.#step) : Number.POSITIVE_INFINITY;
    // The kept samples start at #firstKept, which only changes once the new samples are made.
    const sampleAt = (index: number): number => this.#samples[index - this.#firstKept] ?? 0;
    while (this.#made < total) {
      const position = this.#made * this.#step;
      // Before the audio ends, a sample waits for the one after its position.
      if (!hasEnded && Math.floor(position) >= last) {
        break;
      }
      this.#pending.push(interpolate(sampleAt, position, last));
      this.#made += 1;
    }
    // The samples before the next position are read no more.
    const nextFirst = Math.min(Math.floor(this.#made * this.#step), last);
    if (nextFirst > this.#firstKept) {
      this.#samples.splice(0, nextFirst - this.#firstKept);
      this.#firstKept = nextFirst;
    }
  }

  /** Cuts the frames that the samples fill, and, once the audio has ended, the one that remains. */
  #cutFrames(hasEnded: boolean): Uint8Array[] {
    const frames: Uint8Array[] = [];
    while (this.#pending.length >= INTERCOM_FRAME_SAMPLES) {
      frames.push(encodeFrame(this.#pending.splice(0, INTERCOM_FRAME_SAMPLES)));
    }
    if (hasEnded && this.#pending.length > 0) {
      frames.push(encodeFrame(this.#pending.splice(0)));
    }
    return frames;
  }
}
