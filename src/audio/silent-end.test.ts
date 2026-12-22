import { describe, expect, it } from 'vitest';

import { encodeIntercomFrames } from './intercom-frames.ts';
import { joinBytes } from './join-bytes.ts';
import { SilentEndCutter } from './silent-end.ts';
import { makeStreamedWav } from './streamed-wav.ts';
import {
  computeWavAudioMs,
  encodeWav,
  findMonoWavPcm,
  isPlayableWav,
  WAV_HEADER_BYTES,
} from './wav.ts';

/** Phonon's sample rate, in hertz: 50 ms of it are 1200 samples. */
const RATE = 24_000;

/** The samples of a voice: a wave of 8000, which is loud, for so many samples. */
function voice(samples: number): number[] {
  return Array.from({ length: samples }, (_, index) => (index % 2 === 0 ? 8_000 : -8_000));
}

/** So many samples of digital silence. */
function silence(samples: number): number[] {
  return new Array<number>(samples).fill(0);
}

/** 16-bit little-endian PCM of the samples. */
function encodePcm(samples: readonly number[]): Uint8Array {
  const pcm = new Uint8Array(samples.length * 2);
  const view = new DataView(pcm.buffer);
  for (const [index, sample] of samples.entries()) {
    view.setInt16(index * 2, sample, true);
  }
  return pcm;
}

/** A WAV that declares the size of its samples, as say writes it. */
function makeWav(samples: readonly number[], sampleRate = RATE): Uint8Array {
  return encodeWav(encodePcm(samples), sampleRate);
}

/** The samples of a WAV of 16-bit mono PCM, as the readers find them. */
function readSamples(wav: Uint8Array): number[] {
  const pcm = findMonoWavPcm(wav)?.pcm ?? new Uint8Array(0);
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.length - (pcm.length % 2));
  return Array.from({ length: view.byteLength / 2 }, (_, index) => view.getInt16(index * 2, true));
}

/** What the cutter hands out for the audio, pushed in pieces of so many bytes, then ended. */
function cutInPieces(audio: Uint8Array, pieceBytes: number): Uint8Array {
  const cutter = new SilentEndCutter();
  const handedOut: Uint8Array[] = [];
  for (let start = 0; start < audio.length; start += pieceBytes) {
    handedOut.push(cutter.push(audio.subarray(start, start + pieceBytes)));
  }
  handedOut.push(cutter.end());
  return joinBytes(handedOut);
}

/** What the cutter hands out for the audio when it comes in one piece. */
function cutWhole(audio: Uint8Array): Uint8Array {
  return cutInPieces(audio, audio.length);
}

describe('the silence that ends a voice', () => {
  it('is cut to 50 ms after the voice, from 1.2 s', () => {
    const cut = cutWhole(makeWav([...voice(12_000), ...silence(28_800)]));

    expect(readSamples(cut)).toEqual([...voice(12_000), ...silence(1_200)]);
  });

  it('is cut from the audio that a streamed WAV carries, whose header leaves its sizes open', () => {
    const streamed = makeStreamedWav(encodePcm([...voice(12_000), ...silence(28_800)]), RATE);

    expect(readSamples(cutWhole(streamed))).toEqual([...voice(12_000), ...silence(1_200)]);
  });

  it.each([
    { sampleRate: 22_050, kept: 1_102 },
    { sampleRate: 24_000, kept: 1_200 },
    { sampleRate: 48_000, kept: 2_400 },
  ])(
    'is cut to $kept samples at $sampleRate Hz, the most that fit in 50 ms',
    ({ sampleRate, kept }) => {
      const cut = cutWhole(makeWav([...voice(3_000), ...silence(60_000)], sampleRate));

      expect(readSamples(cut)).toEqual([...voice(3_000), ...silence(kept)]);
    },
  );

  it('is kept whole when it is 50 ms long, and cut to 50 ms when it is a sample longer', () => {
    const exactly = makeWav([...voice(3_000), ...silence(1_200)]);
    const longer = makeWav([...voice(3_000), ...silence(1_201)]);

    expect(cutWhole(exactly)).toEqual(exactly);
    expect(readSamples(cutWhole(longer))).toEqual([...voice(3_000), ...silence(1_200)]);
  });

  it('is cut after the last sound, whatever comes before it', () => {
    const cut = cutWhole(
      makeWav([
        ...silence(5_000),
        ...voice(2_000),
        ...silence(12_000),
        ...voice(2_000),
        ...silence(9_000),
      ]),
    );

    expect(readSamples(cut)).toEqual([
      ...silence(5_000),
      ...voice(2_000),
      ...silence(12_000),
      ...voice(2_000),
      ...silence(1_200),
    ]);
  });
});

describe('the silence before a voice and between its sounds', () => {
  it('is left whole before the voice, though it lasts 0.7 s', () => {
    const cut = cutWhole(makeWav([...silence(16_800), ...voice(4_800), ...silence(24_000)]));

    expect(readSamples(cut)).toEqual([...silence(16_800), ...voice(4_800), ...silence(1_200)]);
  });

  it('is left whole between two sounds, though it lasts 0.5 s', () => {
    const cut = cutWhole(
      makeWav([...voice(7_200), ...silence(12_000), ...voice(7_200), ...silence(28_800)]),
    );

    expect(readSamples(cut)).toEqual([
      ...voice(7_200),
      ...silence(12_000),
      ...voice(7_200),
      ...silence(1_200),
    ]);
  });
});

describe('what counts as silence', () => {
  // The level is minus 54 dBFS, which is a sample of 65.4: 65 is silence, and 66 is a sound.
  it.each([65, -65])('is a sample of %d, however long it goes on after the voice', (quiet) => {
    const audio = makeWav([...voice(3_000), ...new Array<number>(6_000).fill(quiet)]);

    expect(readSamples(cutWhole(audio))).toEqual([
      ...voice(3_000),
      ...new Array<number>(1_200).fill(quiet),
    ]);
  });

  it.each([66, -66])('is not a sample of %d, which is the end of the voice', (soft) => {
    const audio = makeWav([
      ...voice(3_000),
      ...new Array<number>(6_000).fill(soft),
      ...silence(6_000),
    ]);

    expect(readSamples(cutWhole(audio))).toEqual([
      ...voice(3_000),
      ...new Array<number>(6_000).fill(soft),
      ...silence(1_200),
    ]);
  });

  it('is not the lowest sample of 16 bits, which is full scale', () => {
    const audio = makeWav([...voice(100), -32_768, ...silence(6_000)]);

    expect(readSamples(cutWhole(audio))).toEqual([...voice(100), -32_768, ...silence(1_200)]);
  });
});

describe('an audio with nothing to cut', () => {
  it('is left as it is when it has no sound at all', () => {
    const audio = makeWav(silence(48_000));

    expect(cutWhole(audio)).toEqual(audio);
  });

  it('is left as it is when it only holds samples as quiet as silence', () => {
    const audio = makeWav(new Array<number>(48_000).fill(40));

    expect(cutWhole(audio)).toEqual(audio);
  });

  it('is left as it is when it holds no sample, only its header', () => {
    const audio = makeWav([]);

    expect(cutWhole(audio)).toEqual(audio);
  });

  it('is left as it is when it ends with a sound', () => {
    const audio = makeWav([...silence(2_000), ...voice(9_000)]);

    expect(cutWhole(audio)).toEqual(audio);
  });

  it('is left as it is when the sound is followed by a half sample, which is no audio to cut', () => {
    const audio = joinBytes([makeWav([...silence(100), ...voice(2_000)]), new Uint8Array([0x2a])]);

    expect(cutWhole(audio)).toEqual(audio);
  });

  it.each([
    {
      what: '8-bit samples',
      change: (header: DataView) => {
        header.setUint16(34, 8, true);
      },
    },
    {
      what: 'two channels',
      change: (header: DataView) => {
        header.setUint16(22, 2, true);
      },
    },
    {
      what: 'a format other than PCM',
      change: (header: DataView) => {
        header.setUint16(20, 3, true);
      },
    },
  ])('is left as it is when it has $what, whatever the pieces it comes in', ({ change }) => {
    const audio = makeWav([...voice(3_000), ...silence(30_000)]);
    change(new DataView(audio.buffer));

    expect(cutWhole(audio)).toEqual(audio);
    expect(cutInPieces(audio, 777)).toEqual(audio);
  });

  it('is left as it is when it is no WAV', () => {
    const notAWav = new TextEncoder().encode('Not a WAV, but it is long enough to have a header.');

    expect(cutWhole(notAWav)).toEqual(notAWav);
    expect(cutInPieces(notAWav, 5)).toEqual(notAWav);
  });

  it('is left as it is when a chunk follows its samples, which a cut would leave out of place', () => {
    const audio = makeWav([...voice(3_000), ...silence(30_000)]);
    const chunk = [...new TextEncoder().encode('LIST'), 4, 0, 0, 0, 1, 2, 3, 4];
    const withChunk = joinBytes([audio, new Uint8Array(chunk)]);

    expect(cutWhole(withChunk)).toEqual(withChunk);
    expect(cutInPieces(withChunk, 1_000)).toEqual(withChunk);
  });
});

describe('the audio in pieces', () => {
  /** A header with a chunk of filler before the data, as say writes its own: 4096 bytes. */
  function makeWavWithFiller(samples: readonly number[]): Uint8Array {
    const wav = makeWav(samples);
    const fillerBytes = 4_096 - WAV_HEADER_BYTES - 8;
    const filler = joinBytes([
      new TextEncoder().encode('FLLR'),
      new Uint8Array([fillerBytes & 0xff, fillerBytes >> 8, 0, 0]),
      new Uint8Array(fillerBytes),
    ]);
    return joinBytes([wav.subarray(0, 36), filler, wav.subarray(36)]);
  }

  const samples = [
    ...silence(300),
    ...voice(4_000),
    ...silence(9_000),
    ...voice(1_001),
    ...silence(25_000),
  ];
  const audios = [
    { what: 'declared sizes', audio: makeWav(samples) },
    { what: 'open sizes', audio: makeStreamedWav(encodePcm(samples), RATE) },
    { what: 'a long header', audio: makeWavWithFiller(samples) },
  ];

  it.each(audios)('gives, in $what, the same bytes in any pieces as in one', ({ audio }) => {
    const inOnePiece = cutWhole(audio);

    for (const pieceBytes of [1, 2, 3, 7, 43, 44, 45, 1_000, 4_097, 20_000]) {
      expect(cutInPieces(audio, pieceBytes)).toEqual(inOnePiece);
    }
  });

  it.each(audios)('cuts, in $what, to the samples of the audio in one piece', ({ audio }) => {
    expect(readSamples(cutInPieces(audio, 997))).toEqual([
      ...silence(300),
      ...voice(4_000),
      ...silence(9_000),
      ...voice(1_001),
      ...silence(1_200),
    ]);
  });

  it('gives the same bytes when the pieces cut every sample in two, so that each half waits for the other', () => {
    const audio = makeWav([...voice(100), ...silence(5_000), ...voice(100), ...silence(5_000)]);

    expect(cutInPieces(audio, 1)).toEqual(cutWhole(audio));
  });
});

describe('what the cutter hands out as the audio comes', () => {
  // The header of a stream, which does not know yet how many samples are to come.
  const header = makeStreamedWav(new Uint8Array(0), RATE);

  it('hands out the header, and a voice that follows it, at once', () => {
    const cutter = new SilentEndCutter();
    const piece = joinBytes([header, encodePcm(voice(100))]);

    expect(cutter.push(piece)).toEqual(piece);
  });

  it('hands out the silence before the voice at once, and nothing at the end', () => {
    const cutter = new SilentEndCutter();
    const piece = joinBytes([header, encodePcm(silence(20_000))]);

    expect(cutter.push(piece)).toEqual(piece);
    expect(cutter.end()).toEqual(new Uint8Array(0));
  });

  it('waits to hand out the silence after a sound until a sound follows it, then hands it out whole', () => {
    const cutter = new SilentEndCutter();
    cutter.push(joinBytes([header, encodePcm(voice(100))]));

    const first = cutter.push(encodePcm(silence(5_000)));
    const second = cutter.push(encodePcm(silence(5_000)));
    const third = cutter.push(encodePcm([...voice(10), ...silence(3_000)]));

    expect(first).toEqual(new Uint8Array(0));
    expect(second).toEqual(new Uint8Array(0));
    expect(third).toEqual(encodePcm([...silence(10_000), ...voice(10)]));
    expect(cutter.end()).toEqual(encodePcm(silence(1_200)));
  });

  it('hands out the sound that ends a piece at once, and the silence that ends it once a sound follows', () => {
    const cutter = new SilentEndCutter();
    cutter.push(joinBytes([header, encodePcm(voice(100))]));

    expect(cutter.push(encodePcm([...voice(10), ...silence(300)]))).toEqual(encodePcm(voice(10)));
    expect(cutter.push(encodePcm([...silence(300), ...voice(10)]))).toEqual(
      encodePcm([...silence(600), ...voice(10)]),
    );
  });

  it('waits for the data chunk to begin before it hands out the header, which comes in pieces', () => {
    const cutter = new SilentEndCutter();

    expect(cutter.push(header.subarray(0, 20))).toEqual(new Uint8Array(0));
    expect(cutter.push(header.subarray(20, WAV_HEADER_BYTES - 1))).toEqual(new Uint8Array(0));
    expect(
      cutter.push(joinBytes([header.subarray(WAV_HEADER_BYTES - 1), encodePcm(voice(4))])),
    ).toEqual(joinBytes([header, encodePcm(voice(4))]));
  });

  it('holds the header that never ends, and hands it out at the end', () => {
    const cutter = new SilentEndCutter();
    cutter.push(header.subarray(0, 30));

    expect(cutter.end()).toEqual(header.subarray(0, 30));
  });

  it('hands out, when the voice fails, what it holds, whole, and then lets what comes pass', () => {
    const cutter = new SilentEndCutter();
    cutter.push(joinBytes([header, encodePcm(voice(100))]));
    cutter.push(encodePcm(silence(10_000)));
    cutter.push(new Uint8Array([7]));

    expect(cutter.release()).toEqual(joinBytes([encodePcm(silence(10_000)), new Uint8Array([7])]));
    expect(cutter.end()).toEqual(new Uint8Array(0));
    expect(cutter.push(encodePcm(silence(9)))).toEqual(encodePcm(silence(9)));
  });

  it('hands out the header it holds, when the voice fails before it is whole', () => {
    const cutter = new SilentEndCutter();
    cutter.push(header.subarray(0, 30));

    expect(cutter.release()).toEqual(header.subarray(0, 30));
  });
});

describe('the audio that the cutter holds back', () => {
  const header = makeStreamedWav(new Uint8Array(0), RATE);

  it('is none for a header that is not whole yet, and for silence before the first sound', () => {
    const cutter = new SilentEndCutter();

    cutter.push(header.subarray(0, 30));
    expect(cutter.computeHeldMs()).toBe(0);
    cutter.push(joinBytes([header.subarray(30), encodePcm(silence(2_400))]));
    expect(cutter.computeHeldMs()).toBe(0);
  });

  it('is the silence that follows the last sound that came, in milliseconds', () => {
    const cutter = new SilentEndCutter();

    cutter.push(joinBytes([header, encodePcm(voice(100))]));
    expect(cutter.computeHeldMs()).toBe(0);
    // At 24 000 samples a second, 2400 samples are 100 ms.
    cutter.push(encodePcm(silence(2_400)));
    expect(cutter.computeHeldMs()).toBe(100);
    cutter.push(encodePcm(silence(4_800)));
    expect(cutter.computeHeldMs()).toBe(300);
  });

  it('counts the silence that ends a piece that holds a sound, and not the half of a sample', () => {
    const cutter = new SilentEndCutter();
    cutter.push(header);

    cutter.push(encodePcm([...voice(100), ...silence(2_400)]));
    expect(cutter.computeHeldMs()).toBe(100);
    cutter.push(new Uint8Array([0]));
    expect(cutter.computeHeldMs()).toBe(100);
  });

  it('is none again once a sound follows the silence, which goes on whole', () => {
    const cutter = new SilentEndCutter();
    cutter.push(joinBytes([header, encodePcm([...voice(100), ...silence(2_400)])]));

    cutter.push(encodePcm(voice(10)));

    expect(cutter.computeHeldMs()).toBe(0);
  });

  it('is none once the audio has ended, or the voice has failed', () => {
    const ended = new SilentEndCutter();
    ended.push(joinBytes([header, encodePcm([...voice(100), ...silence(2_400)])]));
    const failed = new SilentEndCutter();
    failed.push(joinBytes([header, encodePcm([...voice(100), ...silence(2_400)])]));

    ended.end();
    failed.release();

    expect(ended.computeHeldMs()).toBe(0);
    expect(failed.computeHeldMs()).toBe(0);
  });

  it('is none for audio that is not 16-bit mono PCM, which goes on as it is', () => {
    const cutter = new SilentEndCutter();
    const stereo = makeWav([...voice(100), ...silence(2_400)]);
    new DataView(stereo.buffer).setUint16(22, 2, true);

    cutter.push(stereo);

    expect(cutter.computeHeldMs()).toBe(0);
  });
});

describe('the audio that is cut', () => {
  const cut = cutWhole(makeWav([...voice(12_000), ...silence(28_800)]));
  const streamedCut = cutWhole(
    makeStreamedWav(encodePcm([...voice(12_000), ...silence(28_800)]), RATE),
  );

  it.each([
    { what: 'declared sizes', audio: cut },
    { what: 'open sizes', audio: streamedCut },
  ])('is still a WAV that the speaker plays, with $what', ({ audio }) => {
    expect(isPlayableWav(audio)).toBe(true);
    expect(findMonoWavPcm(audio)?.sampleRate).toBe(RATE);
    // 12 000 samples of voice and 1200 of silence, at 24 000 a second.
    expect(computeWavAudioMs(audio)).toBe(550);
  });

  it('keeps its header as it came, which says more samples than are left', () => {
    const wav = makeWav([...voice(12_000), ...silence(28_800)]);

    expect(cut.subarray(0, WAV_HEADER_BYTES)).toEqual(wav.subarray(0, WAV_HEADER_BYTES));
    expect(cut.length).toBe(WAV_HEADER_BYTES + 2 * 13_200);
  });

  it.each([
    { what: 'declared sizes', audio: cut },
    { what: 'open sizes', audio: streamedCut },
  ])("is still audio that the robot's intercom takes, with $what", ({ audio }) => {
    const frames = encodeIntercomFrames(audio);

    // 13 200 samples at 24 kHz are 26 400 at 48 kHz, which are 27.5 frames of 960 samples.
    expect(frames.ok && frames.frames.length).toBe(28);
  });
});
