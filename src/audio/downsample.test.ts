import { describe, expect, it } from 'vitest';

import { MicrophoneDownsampler } from './downsample.ts';
import type { AudioFrame } from './frames.ts';

const INPUT_RATE = 48_000;
const OUTPUT_RATE = 16_000;
/** The intercom's frames: 20 ms of 48 kHz mono 16-bit PCM. */
const INTERCOM_FRAME_SAMPLES = 960;

/** A tone of the frequency, at the amplitude, as the intercom's 20 ms frames of PCM. */
function makeToneFrames(hertz: number, amplitude: number, seconds: number): Uint8Array[] {
  const samples = Math.round(seconds * INPUT_RATE);
  const frames: Uint8Array[] = [];
  for (let start = 0; start < samples; start += INTERCOM_FRAME_SAMPLES) {
    const frame = new Uint8Array(INTERCOM_FRAME_SAMPLES * 2);
    const view = new DataView(frame.buffer);
    for (let index = 0; index < INTERCOM_FRAME_SAMPLES; index += 1) {
      const time = (start + index) / INPUT_RATE;
      view.setInt16(index * 2, Math.round(amplitude * Math.sin(2 * Math.PI * hertz * time)), true);
    }
    frames.push(frame);
  }
  return frames;
}

/** All the frames that the downsampler hands out for the PCM, in order, the last one flushed. */
function downsample(pcm: readonly Uint8Array[]): AudioFrame[] {
  const downsampler = new MicrophoneDownsampler();
  return [...pcm.flatMap((frame) => downsampler.push(frame)), ...downsampler.flush()];
}

/** The root mean square of the samples, past the first tenth of a second, where the filter settles. */
function rootMeanSquare(frames: readonly AudioFrame[]): number {
  const samples = frames.flatMap((frame) => [...frame]).slice(OUTPUT_RATE / 10, -OUTPUT_RATE / 10);
  return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
}

describe("the robot microphone's downsampling, from 48 kHz to 16 kHz", () => {
  it('passes a tone of the voice band, at its level', () => {
    const amplitude = 10_000;

    const frames = downsample(makeToneFrames(1_000, amplitude, 1));

    // A sine of that amplitude has a root mean square of amplitude / sqrt(2).
    expect(rootMeanSquare(frames) / (amplitude / Math.SQRT2)).toBeCloseTo(1, 1);
  });

  it('cuts a tone above the 8 kHz that 16 kHz can hold, rather than fold it back to 6 kHz', () => {
    const amplitude = 10_000;

    const frames = downsample(makeToneFrames(10_000, amplitude, 1));

    // Kept one sample in three without a filter, the tone would come back at 6 kHz, whole.
    expect(rootMeanSquare(frames)).toBeLessThan((amplitude / Math.SQRT2) * 0.01);
  });

  it('keeps the timing: one sample in three, in whole frames of 512, the last one padded', () => {
    const frames = downsample(makeToneFrames(1_000, 10_000, 3));

    // 3 s of 48 kHz are 48,000 samples of 16 kHz: 93 whole frames, and 384 samples padded.
    expect(frames).toHaveLength(94);
    expect(frames.every((frame) => frame.length === 512)).toBe(true);
    expect([...(frames.at(-1) ?? [])].slice(384).every((sample) => sample === 0)).toBe(true);
  });
});
