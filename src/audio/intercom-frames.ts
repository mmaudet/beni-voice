import { findMonoWavPcm } from './wav.ts';

/** The sample rate of nebi-cockpit's intercom, in hertz. */
export const INTERCOM_SAMPLE_RATE = 48_000;

/** How much audio a frame of the intercom holds, in milliseconds. */
export const INTERCOM_FRAME_MS = 20;

const BYTES_PER_SAMPLE = 2;

/** How many samples a frame of the intercom holds: 960. */
export const INTERCOM_FRAME_SAMPLES = (INTERCOM_SAMPLE_RATE * INTERCOM_FRAME_MS) / 1_000;

/** How many bytes a frame of the intercom holds: 1,920, as its samples are mono and 16-bit. */
export const INTERCOM_FRAME_BYTES = INTERCOM_FRAME_SAMPLES * BYTES_PER_SAMPLE;

/** A WAV cut into the intercom's frames, or why it could not be. */
export type IntercomAudio =
  | { readonly ok: true; readonly frames: readonly Uint8Array[] }
  | { readonly ok: false; readonly error: string };

/**
 * Cuts a WAV into the frames that nebi-cockpit's intercom takes: 20 ms of 48 kHz mono 16-bit
 * little-endian samples each. Audio sampled at another rate is resampled first.
 */
export function encodeIntercomFrames(wav: Uint8Array): IntercomAudio {
  const found = findMonoWavPcm(wav);
  if (found === null) {
    return { ok: false, error: 'the audio is no 16-bit mono WAV' };
  }
  if (found.pcm.length < BYTES_PER_SAMPLE) {
    return { ok: false, error: 'the audio holds no sample' };
  }
  const pcm = encodeSamples(resample(decodeSamples(found.pcm), found.sampleRate));
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < pcm.length; offset += INTERCOM_FRAME_BYTES) {
    // A new frame is all zeros, so the part that the audio does not fill is silence.
    const frame = new Uint8Array(INTERCOM_FRAME_BYTES);
    frame.set(pcm.subarray(offset, offset + INTERCOM_FRAME_BYTES));
    frames.push(frame);
  }
  return { ok: true, frames };
}

/**
 * The samples at the intercom's rate, each read on a straight line between the two samples around
 * it. The samples past the last one keep its value, as nothing comes after it.
 */
function resample(samples: Int16Array, sampleRate: number): Int16Array {
  if (sampleRate === INTERCOM_SAMPLE_RATE) {
    return samples;
  }
  const step = sampleRate / INTERCOM_SAMPLE_RATE;
  const resampled = new Int16Array(Math.round(samples.length / step));
  const last = samples.length - 1;
  for (let index = 0; index < resampled.length; index += 1) {
    const position = index * step;
    const before = Math.min(Math.floor(position), last);
    const after = Math.min(before + 1, last);
    const weight = position - before;
    resampled[index] = Math.round(
      (samples[before] ?? 0) * (1 - weight) + (samples[after] ?? 0) * weight,
    );
  }
  return resampled;
}

/** Reads 16-bit little-endian samples, on any platform. */
function decodeSamples(pcm: Uint8Array): Int16Array {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samples = new Int16Array(Math.floor(pcm.length / BYTES_PER_SAMPLE));
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getInt16(index * BYTES_PER_SAMPLE, true);
  }
  return samples;
}

/** Writes the samples as 16-bit little-endian PCM, on any platform. */
function encodeSamples(samples: Int16Array): Uint8Array {
  const pcm = new Uint8Array(samples.length * BYTES_PER_SAMPLE);
  const view = new DataView(pcm.buffer);
  for (const [index, sample] of samples.entries()) {
    view.setInt16(index * BYTES_PER_SAMPLE, sample, true);
  }
  return pcm;
}
