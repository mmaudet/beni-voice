import { describe, expect, it } from 'vitest';

import { encodeWav, findWavPcm } from './wav.ts';

/** 16-bit little-endian PCM of the samples 0, 1, 2 and 3. */
const PCM = new Uint8Array([0, 0, 1, 0, 2, 0, 3, 0]);

describe('the PCM found in a WAV', () => {
  it('is the samples that encodeWav wrote, when the WAV has the sample rate asked', () => {
    expect(findWavPcm(encodeWav(PCM, 16_000), 16_000)).toEqual(PCM);
  });

  it('is found whatever chunks come before the samples', () => {
    const wav = encodeWav(PCM, 16_000);
    // A chunk of 4 bytes goes between the format chunk, which ends at the 36th byte, and the data.
    const filler = [...new TextEncoder().encode('FLLR'), 4, 0, 0, 0, 0, 0, 0, 0];
    const withFiller = new Uint8Array([...wav.subarray(0, 36), ...filler, ...wav.subarray(36)]);
    new DataView(withFiller.buffer).setUint32(4, withFiller.length - 8, true);

    expect(findWavPcm(withFiller, 16_000)).toEqual(PCM);
  });

  it.each([
    {
      what: 'another sample rate',
      change: (header: DataView) => {
        header.setUint32(24, 22_050, true);
      },
    },
    {
      what: 'two channels',
      change: (header: DataView) => {
        header.setUint16(22, 2, true);
      },
    },
    {
      what: '8-bit samples',
      change: (header: DataView) => {
        header.setUint16(34, 8, true);
      },
    },
    {
      what: 'a format other than PCM',
      change: (header: DataView) => {
        header.setUint16(20, 3, true);
      },
    },
  ])('is none when the WAV has $what', ({ change }) => {
    const wav = encodeWav(PCM, 16_000);
    change(new DataView(wav.buffer));

    expect(findWavPcm(wav, 16_000)).toBeNull();
  });

  it('is none for bytes that are no WAV', () => {
    expect(findWavPcm(new TextEncoder().encode('Not a WAV, but long enough'), 16_000)).toBeNull();
  });
});
