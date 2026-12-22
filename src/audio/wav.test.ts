import { describe, expect, it } from 'vitest';

import { makeStreamedWav } from './streamed-wav.ts';
import { encodeWav, findWavLayout, findWavPcm, isMono16BitPcm, WAV_HEADER_BYTES } from './wav.ts';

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

describe('the layout of a WAV', () => {
  it('is what the format chunk says, where the samples begin and how many bytes the data chunk declares', () => {
    expect(findWavLayout(encodeWav(PCM, 16_000))).toEqual({
      format: {
        code: 1,
        channels: 1,
        sampleRate: 16_000,
        bytesPerSecond: 32_000,
        bitsPerSample: 16,
      },
      dataOffset: WAV_HEADER_BYTES,
      dataBytes: PCM.length,
    });
  });

  it('is found whatever chunks come before the samples', () => {
    const wav = encodeWav(PCM, 16_000);
    const filler = [...new TextEncoder().encode('FLLR'), 4, 0, 0, 0, 0, 0, 0, 0];
    const withFiller = new Uint8Array([...wav.subarray(0, 36), ...filler, ...wav.subarray(36)]);

    expect(findWavLayout(withFiller)?.dataOffset).toBe(WAV_HEADER_BYTES + filler.length);
  });

  it('says that the size of the samples is open when the header of a streamed WAV leaves it so', () => {
    expect(findWavLayout(makeStreamedWav(PCM, 24_000))?.dataBytes).toBe(0xff_ff_ff_ff);
  });

  it('is found once the header of the data chunk is whole, before any sample', () => {
    const wav = encodeWav(PCM, 16_000);

    expect(findWavLayout(wav.subarray(0, WAV_HEADER_BYTES - 1))).toBeNull();
    expect(findWavLayout(wav.subarray(0, WAV_HEADER_BYTES))?.dataOffset).toBe(WAV_HEADER_BYTES);
  });

  it('has no format when the WAV has no format chunk before its data', () => {
    const wav = encodeWav(PCM, 16_000);
    const withoutFormat = new Uint8Array([...wav.subarray(0, 12), ...wav.subarray(36)]);

    expect(findWavLayout(withoutFormat)).toEqual({ format: null, dataOffset: 20, dataBytes: 8 });
  });

  it('is none for bytes that are no WAV', () => {
    expect(findWavLayout(new TextEncoder().encode('Not a WAV, but long enough'))).toBeNull();
  });
});

describe('the test for 16-bit mono PCM', () => {
  it('is true of the format that encodeWav writes', () => {
    const { format } = findWavLayout(encodeWav(PCM, 16_000)) ?? { format: null };

    expect(isMono16BitPcm(format)).toBe(true);
  });

  it.each([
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
  ])('is false of a WAV with $what', ({ change }) => {
    const wav = encodeWav(PCM, 16_000);
    change(new DataView(wav.buffer));
    const { format } = findWavLayout(wav) ?? { format: null };

    expect(isMono16BitPcm(format)).toBe(false);
  });

  it('is false of a WAV with no format chunk', () => {
    expect(isMono16BitPcm(null)).toBe(false);
  });
});
