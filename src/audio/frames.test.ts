import { describe, expect, it } from 'vitest';

import {
  type AudioFrame,
  encodeFramesAsWav,
  FRAME_MS,
  FRAME_SAMPLES,
  FrameCutter,
  isDigitalSilence,
} from './frames.ts';
import { computeWavAudioMs, WAV_HEADER_BYTES } from './wav.ts';

/** 16-bit little-endian PCM, as ffmpeg writes it, of the samples given. */
function makePcm(samples: readonly number[]): Uint8Array {
  const pcm = new Uint8Array(samples.length * 2);
  const view = new DataView(pcm.buffer);
  samples.forEach((sample, index) => {
    view.setInt16(index * 2, sample, true);
  });
  return pcm;
}

/** The samples 0, 1, 2 and so on, as many as asked. */
function countUp(length: number): number[] {
  return Array.from({ length }, (_, index) => index);
}

/** As many samples of silence as asked. */
function zeros(length: number): number[] {
  return Array.from({ length }, () => 0);
}

describe('the length of a frame', () => {
  it('is 32 ms, as the 512 samples that a frame holds are 32 ms of 16 kHz audio', () => {
    expect(FRAME_MS).toBe(32);
  });
});

describe('the frames cut from PCM', () => {
  it('are whole frames of 512 samples, in order, of the samples that came', () => {
    const cutter = new FrameCutter();

    const frames = cutter.push(makePcm(countUp(2 * FRAME_SAMPLES)));

    expect(frames.map((frame) => frame.length)).toEqual([512, 512]);
    expect(frames.map((frame) => [frame[0], frame.at(-1)])).toEqual([
      [0, 511],
      [512, 1023],
    ]);
  });

  it.each([1, 3, 700, 1024, 1500, 4096])(
    'are the same when the PCM comes in chunks of %i bytes, with a last frame padded with zeros',
    (chunkBytes) => {
      const pcm = makePcm(countUp(2.5 * FRAME_SAMPLES));
      const cutter = new FrameCutter();

      const frames: AudioFrame[] = [];
      for (let start = 0; start < pcm.length; start += chunkBytes) {
        frames.push(...cutter.push(pcm.subarray(start, start + chunkBytes)));
      }
      frames.push(...cutter.flush());

      expect(frames.flatMap((frame) => [...frame])).toEqual([
        ...countUp(2.5 * FRAME_SAMPLES),
        ...zeros(FRAME_SAMPLES / 2),
      ]);
    },
  );
});

describe('the last frame of the audio', () => {
  it('is what never came as a whole frame, padded with zeros to a whole frame', () => {
    const cutter = new FrameCutter();
    cutter.push(makePcm(countUp(FRAME_SAMPLES + 3)));

    const frames = cutter.flush();

    expect(frames.map((frame) => [...frame])).toEqual([
      [FRAME_SAMPLES, FRAME_SAMPLES + 1, FRAME_SAMPLES + 2, ...zeros(FRAME_SAMPLES - 3)],
    ]);
  });

  it('is none when the audio ended on a whole frame, or before any sample', () => {
    const cutter = new FrameCutter();
    cutter.push(makePcm(countUp(FRAME_SAMPLES)));

    expect(cutter.flush()).toEqual([]);
    expect(new FrameCutter().flush()).toEqual([]);
  });

  it('leaves out a last byte that is no whole sample, and is handed out once', () => {
    const cutter = new FrameCutter();
    cutter.push(makePcm([5, 6]));
    cutter.push(new Uint8Array([7]));

    const frames = cutter.flush();

    expect(frames.map((frame) => [...frame.subarray(0, 3)])).toEqual([[5, 6, 0]]);
    expect(cutter.flush()).toEqual([]);
  });
});

/** A frame whose samples all have the same value. */
function makeFrame(value: number): AudioFrame {
  return new Int16Array(FRAME_SAMPLES).fill(value);
}

describe('the WAV of frames', () => {
  it('holds their samples, in order, at 16 kHz mono 16-bit', () => {
    const wav = encodeFramesAsWav([makeFrame(1), makeFrame(-2)]);

    const header = new DataView(wav.buffer, wav.byteOffset, WAV_HEADER_BYTES);
    expect({
      channels: header.getUint16(22, true),
      sampleRate: header.getUint32(24, true),
      bitsPerSample: header.getUint16(34, true),
    }).toEqual({ channels: 1, sampleRate: 16_000, bitsPerSample: 16 });
    expect(computeWavAudioMs(wav)).toBe(64);
    const samples = new DataView(wav.buffer, wav.byteOffset + WAV_HEADER_BYTES);
    expect(
      Array.from({ length: 2 * FRAME_SAMPLES }, (_, i) => samples.getInt16(i * 2, true)),
    ).toEqual([...makeFrame(1), ...makeFrame(-2)]);
  });
});

describe('digital silence', () => {
  it('is frames whose samples are all exactly zero, as a muted input sends', () => {
    expect(isDigitalSilence([makeFrame(0), makeFrame(0)])).toBe(true);
  });

  it('is not frames in which a single sample is not zero', () => {
    const noisy = makeFrame(0);
    noisy[FRAME_SAMPLES - 1] = 1;

    expect(isDigitalSilence([makeFrame(0), noisy])).toBe(false);
  });
});
