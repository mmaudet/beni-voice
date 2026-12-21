import { encodeWav } from './wav.ts';

/** The sample rate of the microphone's audio, in hertz. */
export const MICROPHONE_SAMPLE_RATE = 16_000;

/** How many samples a frame holds: 32 ms of audio, the size that Silero VAD reads. */
export const FRAME_SAMPLES = 512;

/** How long a frame is, in ms, which what counts the frames of the audio tells time by: 32 ms. */
export const FRAME_MS = (FRAME_SAMPLES * 1000) / MICROPHONE_SAMPLE_RATE;

const BYTES_PER_SAMPLE = 2;
const FRAME_BYTES = FRAME_SAMPLES * BYTES_PER_SAMPLE;

/**
 * 32 ms of the microphone's audio: 512 samples of 16 kHz mono 16-bit PCM. Each frame is an array of
 * its own, which everything that reads the audio shares, so none may change it.
 */
export type AudioFrame = Int16Array;

/**
 * Cuts 16-bit little-endian PCM, as ffmpeg writes it, into whole frames, however the PCM is
 * chunked. The part of a frame that has come waits for the rest, and what never completes a frame
 * is handed out by flush, once the audio has ended.
 */
export class FrameCutter {
  #pending: Uint8Array = new Uint8Array(0);

  /** Returns the frames that the chunk completes, in order; none when it completes none. */
  push(chunk: Uint8Array): AudioFrame[] {
    const bytes = new Uint8Array(this.#pending.length + chunk.length);
    bytes.set(this.#pending);
    bytes.set(chunk, this.#pending.length);
    const frames: AudioFrame[] = [];
    let offset = 0;
    for (; offset + FRAME_BYTES <= bytes.length; offset += FRAME_BYTES) {
      frames.push(decodeFrame(bytes, offset));
    }
    this.#pending = bytes.slice(offset);
    return frames;
  }

  /**
   * For when the audio has ended: returns the part of a frame that never came whole, padded with
   * zeros to a whole frame so that no captured sample is lost; none when the audio ended on a whole
   * frame. A last byte that is no whole sample is dropped.
   */
  flush(): AudioFrame[] {
    const sampleBytes = this.#pending.length - (this.#pending.length % BYTES_PER_SAMPLE);
    const padded = new Uint8Array(FRAME_BYTES);
    padded.set(this.#pending.subarray(0, sampleBytes));
    this.#pending = new Uint8Array(0);
    return sampleBytes === 0 ? [] : [decodeFrame(padded, 0)];
  }
}

/** Reads the frame that starts at the offset, as little-endian samples on any platform. */
function decodeFrame(bytes: Uint8Array, offset: number): AudioFrame {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, FRAME_BYTES);
  const frame = new Int16Array(FRAME_SAMPLES);
  for (let index = 0; index < FRAME_SAMPLES; index += 1) {
    frame[index] = view.getInt16(index * BYTES_PER_SAMPLE, true);
  }
  return frame;
}

/** True when every sample of the frames is exactly zero, as a muted input sends. */
export function isDigitalSilence(frames: readonly AudioFrame[]): boolean {
  return frames.every((frame) => frame.every((sample) => sample === 0));
}

/** Wraps the frames, in order, in a WAV header, in memory. */
export function encodeFramesAsWav(frames: readonly AudioFrame[]): Uint8Array {
  const pcm = new Uint8Array(frames.length * FRAME_BYTES);
  const view = new DataView(pcm.buffer);
  for (const [frameIndex, frame] of frames.entries()) {
    for (const [index, sample] of frame.entries()) {
      view.setInt16((frameIndex * FRAME_SAMPLES + index) * BYTES_PER_SAMPLE, sample, true);
    }
  }
  return encodeWav(pcm, MICROPHONE_SAMPLE_RATE);
}
