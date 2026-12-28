import { describe, expect, it } from 'vitest';

import {
  encodeIntercomFrames,
  INTERCOM_FRAME_BYTES,
  type IntercomAudio,
  IntercomFramer,
} from './intercom-frames.ts';
import { joinBytes } from './join-bytes.ts';
import { makeStreamedWav } from './streamed-wav.ts';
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

/**
 * What a framer gives for the pieces, in order, and then for the end of the audio: all its frames,
 * or the first refusal.
 */
function frameInPieces(pieces: readonly Uint8Array[]): IntercomAudio {
  const framer = new IntercomFramer();
  const frames: Uint8Array[] = [];
  for (const piece of pieces) {
    const pushed = framer.push(piece);
    if (!pushed.ok) {
      return pushed;
    }
    frames.push(...pushed.frames);
  }
  const flushed = framer.flush();
  return flushed.ok ? { ok: true, frames: [...frames, ...flushed.frames] } : flushed;
}

/** The bytes cut in pieces of the given sizes, the last piece holding what is left. */
function cutInPieces(bytes: Uint8Array, sizes: readonly number[]): Uint8Array[] {
  const pieces: Uint8Array[] = [];
  let offset = 0;
  for (const size of sizes) {
    if (offset >= bytes.length) {
      break;
    }
    pieces.push(bytes.slice(offset, offset + size));
    offset += size;
  }
  if (offset < bytes.length) {
    pieces.push(bytes.slice(offset));
  }
  return pieces;
}

/** A source of numbers in [0, 1) that gives the same ones for the same seed. */
function makeRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Samples of a made-up voice: a wave with a little noise, which uses the range of 16 bits. */
function makeVoiceSamples(count: number, seed: number): number[] {
  const random = makeRandom(seed);
  return Array.from({ length: count }, (_, index) =>
    Math.round(20_000 * Math.sin(index / 7) + 12_000 * (random() - 0.5)),
  );
}

describe("the frames of a WAV that comes in pieces for the robot's intercom", () => {
  it.each([
    { rate: 48_000 },
    { rate: 24_000 },
    { rate: 22_050 },
    { rate: 16_000 },
    { rate: 44_100 },
    { rate: 96_000 },
  ])(
    'are those of the whole WAV at $rate Hz, whichever way it is cut, in the middle of its header or of a sample too',
    ({ rate }) => {
      // An odd count of samples, so that the last frame is partly filled, and, for the WAV that
      // leaves its sizes open, a last byte that completes no sample.
      const pcm = encodePcm(makeVoiceSamples(3_001, rate));
      const random = makeRandom(rate);

      for (const wav of [
        encodeWav(pcm, rate),
        joinBytes([makeStreamedWav(pcm, rate), new Uint8Array([9])]),
      ]) {
        const whole = encodeIntercomFrames(wav);
        for (const sizes of [
          Array.from({ length: wav.length }, () => 1),
          Array.from({ length: 200 }, () => 1 + Math.floor(random() * 700)),
          Array.from({ length: 200 }, () => 1 + Math.floor(random() * 3_000)),
          [wav.length],
        ]) {
          expect(frameInPieces(cutInPieces(wav, sizes))).toEqual(whole);
        }
      }
    },
  );

  it('are those of a WAV that leaves its sizes open, as Gradium and Phonon stream it', () => {
    const pcm = encodePcm(makeVoiceSamples(2_000, 5));
    const wav = makeStreamedWav(pcm, 24_000);

    expect(frameInPieces(cutInPieces(wav, [44, 1_000, 777, 5_000]))).toEqual(
      encodeIntercomFrames(wav),
    );
  });

  it('leave out what comes after the data chunk, as the whole WAV does', () => {
    const pcm = encodePcm(makeVoiceSamples(1_500, 6));
    const trailer = new TextEncoder().encode('LIST\u0004\u0000\u0000\u0000INFO');
    const wav = joinBytes([encodeWav(pcm, 48_000), trailer]);

    expect(frameInPieces(cutInPieces(wav, [100, 1_000, 2_000]))).toEqual(encodeIntercomFrames(wav));
    expect(frameInPieces(cutInPieces(wav, [100, 1_000, 2_000]))).toEqual({
      ok: true,
      frames: [encodePcm(makeVoiceSamples(1_500, 6).slice(0, 960)), expect.any(Uint8Array)],
    });
  });

  it('come as the samples that complete each of them come, and none before', () => {
    const samples = makeVoiceSamples(1_000, 7);
    const wav = encodeWav(encodePcm(samples), 48_000);
    const framer = new IntercomFramer();

    const header = framer.push(wav.slice(0, 44));
    const shortOfAFrame = framer.push(wav.slice(44, 44 + 959 * 2));
    const lastSampleOfTheFrame = framer.push(wav.slice(44 + 959 * 2, 44 + 960 * 2));
    const nextSamples = framer.push(wav.slice(44 + 960 * 2));
    const end = framer.flush();

    expect(header).toEqual({ ok: true, frames: [] });
    expect(shortOfAFrame).toEqual({ ok: true, frames: [] });
    expect(lastSampleOfTheFrame).toEqual({ ok: true, frames: [encodePcm(samples.slice(0, 960))] });
    expect(nextSamples).toEqual({ ok: true, frames: [] });
    expect(end).toEqual({
      ok: true,
      frames: [encodePcm([...samples.slice(960), ...Array.from({ length: 920 }, () => 0)])],
    });
  });

  it('interpolate between the last sample of a piece and the first of the next at 24 kHz', () => {
    const ramp = Array.from({ length: 480 }, (_, index) => 2 * index);
    const wav = encodeWav(encodePcm(ramp), 24_000);
    const framer = new IntercomFramer();

    // The first piece ends in the middle of the 101st sample, so that the new sample halfway between
    // the 100th and the 101st, which is 199, waits for the rest of the 101st.
    const first = framer.push(wav.slice(0, 44 + 201));
    const second = framer.push(wav.slice(44 + 201));
    const last = framer.flush();

    const frames = [first, second, last].flatMap((pushed) => (pushed.ok ? pushed.frames : []));
    expect(first).toEqual({ ok: true, frames: [] });
    expect(second).toEqual({ ok: true, frames: [] });
    expect(frames).toEqual([encodePcm([...Array.from({ length: 959 }, (_, index) => index), 958])]);
  });

  it('fill the end of the last frame with silence once the audio ends', () => {
    const samples = Array.from({ length: 1_000 }, () => 7);
    const framer = new IntercomFramer();

    const pushed = framer.push(encodeWav(encodePcm(samples), 48_000));
    const flushed = framer.flush();

    expect(pushed).toEqual({ ok: true, frames: [encodePcm(samples.slice(0, 960))] });
    expect(flushed).toEqual({
      ok: true,
      frames: [encodePcm([...samples.slice(960), ...Array.from({ length: 920 }, () => 0)])],
    });
  });

  it('are none once the audio ends on a whole frame', () => {
    const framer = new IntercomFramer();

    const pushed = framer.push(encodeWav(encodePcm(makeVoiceSamples(1_920, 8)), 48_000));
    const flushed = framer.flush();

    expect(pushed.ok && pushed.frames.map(({ length }) => length)).toEqual([
      INTERCOM_FRAME_BYTES,
      INTERCOM_FRAME_BYTES,
    ]);
    expect(flushed).toEqual({ ok: true, frames: [] });
  });

  it.each([
    {
      what: 'a stereo WAV',
      pieces: [withChannels(encodeWav(encodePcm([1, 2, 3, 4]), 48_000), 2)],
    },
    {
      what: 'a stereo WAV whose header comes alone',
      pieces: [withChannels(encodeWav(new Uint8Array(0), 48_000), 2)],
    },
    { what: 'bytes that are no WAV', pieces: [new TextEncoder().encode('no audio here')] },
    {
      what: 'a WAV whose header never ends',
      pieces: [
        joinBytes([
          encodeWav(new Uint8Array(0), 48_000).slice(0, 12),
          new TextEncoder().encode('LIST\u0088\u0013\u0000\u0000'),
          new Uint8Array(5_000),
        ]),
      ],
    },
  ])('are refused for $what, as soon as the piece that shows it comes', ({ pieces }) => {
    const framer = new IntercomFramer();

    expect(framer.push(pieces[0] ?? new Uint8Array(0))).toEqual({
      ok: false,
      error: 'the audio is no 16-bit mono WAV',
    });
  });

  it('are refused for what comes after a refusal as well, and the end of the audio says it too', () => {
    const framer = new IntercomFramer();
    const refused = { ok: false, error: 'the audio is no 16-bit mono WAV' };
    framer.push(new TextEncoder().encode('no audio here'));

    expect(framer.push(encodeWav(encodePcm([1, 2, 3, 4]), 48_000))).toEqual(refused);
    expect(framer.flush()).toEqual(refused);
  });

  it('are refused at the end of the audio when it ended in the middle of the header', () => {
    const framer = new IntercomFramer();
    const pushed = framer.push(encodeWav(encodePcm([1, 2]), 48_000).slice(0, 20));

    expect(pushed).toEqual({ ok: true, frames: [] });
    expect(framer.flush()).toEqual({ ok: false, error: 'the audio is no 16-bit mono WAV' });
  });

  it('are refused at the end of the audio when it holds no sample', () => {
    const framer = new IntercomFramer();
    const pushed = framer.push(encodeWav(new Uint8Array(0), 24_000));

    expect(pushed).toEqual({ ok: true, frames: [] });
    expect(framer.flush()).toEqual({ ok: false, error: 'the audio holds no sample' });
  });

  it('are refused at the end of the audio when it holds a single byte of samples', () => {
    const framer = new IntercomFramer();
    framer.push(encodeWav(new Uint8Array([1]), 24_000));

    expect(framer.flush()).toEqual({ ok: false, error: 'the audio holds no sample' });
  });
});
