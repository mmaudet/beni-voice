import { describe, expect, it } from 'vitest';

import { makeStreamedWav } from '../adapters/fake-http-server.ts';
import { encodeIntercomFrames } from './intercom-frames.ts';
import { encodeWav } from './wav.ts';

/** 16-bit little-endian PCM of the samples. */
function encodePcm(samples: readonly number[]): Uint8Array {
  const pcm = new Uint8Array(samples.length * 2);
  const view = new DataView(pcm.buffer);
  for (const [index, sample] of samples.entries()) {
    view.setInt16(index * 2, sample, true);
  }
  return pcm;
}

/** The WAV, its header changed to say that it has this many channels. */
function withChannels(wav: Uint8Array, channels: number): Uint8Array {
  const changed = wav.slice();
  new DataView(changed.buffer).setUint16(22, channels, true);
  return changed;
}

describe("the frames of a WAV for the robot's intercom", () => {
  it('hold its samples as they are, when it holds 20 ms of 48 kHz audio', () => {
    const pcm = encodePcm(Array.from({ length: 960 }, (_, index) => index - 480));

    expect(encodeIntercomFrames(encodeWav(pcm, 48_000))).toEqual({ ok: true, frames: [pcm] });
  });

  it('hold the samples of a WAV whose header leaves its sizes open, as Gradium and Phonon stream it', () => {
    const pcm = encodePcm(Array.from({ length: 960 }, (_, index) => 480 - index));

    expect(encodeIntercomFrames(makeStreamedWav(pcm, 48_000))).toEqual({
      ok: true,
      frames: [pcm],
    });
  });

  it('hold twice the samples of 24 kHz audio, each new one halfway between its neighbors', () => {
    const ramp = Array.from({ length: 480 }, (_, index) => 2 * index);
    // The last new sample has no neighbor after it, so it keeps the last sample.
    const resampled = [...Array.from({ length: 959 }, (_, index) => index), 958];

    expect(encodeIntercomFrames(encodeWav(encodePcm(ramp), 24_000))).toEqual({
      ok: true,
      frames: [encodePcm(resampled)],
    });
  });

  it('fill the end of the last frame with silence', () => {
    const samples = Array.from({ length: 1_000 }, () => 7);

    expect(encodeIntercomFrames(encodeWav(encodePcm(samples), 48_000))).toEqual({
      ok: true,
      frames: [
        encodePcm(samples.slice(0, 960)),
        encodePcm([...samples.slice(960), ...Array.from({ length: 920 }, () => 0)]),
      ],
    });
  });

  it('keep 20 ms of 22,050 Hz audio as 20 ms, read on a straight line between its samples', () => {
    // A ramp that rises by 48 at each of its 441 samples.
    const ramp = Array.from({ length: 441 }, (_, index) => 48 * index);

    const encoded = encodeIntercomFrames(encodeWav(encodePcm(ramp), 22_050));

    expect(encoded.ok && encoded.frames.length).toBe(1);
    const frame = encoded.ok ? new DataView(encoded.frames[0]?.buffer ?? new ArrayBuffer(0)) : null;
    const sampleAt = (index: number): number | undefined => frame?.getInt16(index * 2, true);
    // The new samples fall every 22,050 / 48,000 = 0.459375 of an old one: the 10th at 4.59375,
    // between 192 and 240, so 220.5, rounded up; the last at 440.54, past the last old sample.
    expect([sampleAt(0), sampleAt(1), sampleAt(10), sampleAt(959)]).toEqual([0, 22, 221, 21_120]);
  });

  it.each([
    { what: 'a stereo WAV', wav: withChannels(encodeWav(encodePcm([1, 2, 3, 4]), 48_000), 2) },
    { what: 'bytes that are no WAV', wav: new TextEncoder().encode('no audio here') },
  ])('are refused for $what', ({ wav }) => {
    expect(encodeIntercomFrames(wav)).toEqual({
      ok: false,
      error: 'the audio is no 16-bit mono WAV',
    });
  });

  it('are refused for a WAV with no sample, as there is nothing to say', () => {
    expect(encodeIntercomFrames(encodeWav(new Uint8Array(0), 24_000))).toEqual({
      ok: false,
      error: 'the audio holds no sample',
    });
  });
});
