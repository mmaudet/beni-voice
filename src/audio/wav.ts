/** The size of the header that encodeWav writes before the samples. */
export const WAV_HEADER_BYTES = 44;
const FORMAT_CHUNK_BYTES = 16;
const PCM_FORMAT = 1;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const BYTES_PER_FRAME = CHANNELS * (BITS_PER_SAMPLE / 8);

/** Wraps 16-bit mono PCM in a WAV header, in memory. */
export function encodeWav(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const wav = new Uint8Array(WAV_HEADER_BYTES + pcm.length);
  const header = new DataView(wav.buffer);
  writeAscii(header, 0, 'RIFF');
  header.setUint32(4, WAV_HEADER_BYTES - 8 + pcm.length, true);
  writeAscii(header, 8, 'WAVE');
  writeAscii(header, 12, 'fmt ');
  header.setUint32(16, FORMAT_CHUNK_BYTES, true);
  header.setUint16(20, PCM_FORMAT, true);
  header.setUint16(22, CHANNELS, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * BYTES_PER_FRAME, true);
  header.setUint16(32, BYTES_PER_FRAME, true);
  header.setUint16(34, BITS_PER_SAMPLE, true);
  writeAscii(header, 36, 'data');
  header.setUint32(40, pcm.length, true);
  wav.set(pcm, WAV_HEADER_BYTES);
  return wav;
}

/** True when the bytes are a WAV file, or its first bytes, with at least one sample. */
export function isPlayableWav(bytes: Uint8Array): boolean {
  return (findWavData(bytes)?.samples.length ?? 0) >= BYTES_PER_FRAME;
}

/** How many milliseconds of audio the samples among a WAV's first bytes hold. */
export function computeWavAudioMs(bytes: Uint8Array): number {
  const data = findWavData(bytes);
  const bytesPerSecond = data?.format?.bytesPerSecond ?? 0;
  return data === null || bytesPerSecond === 0 ? 0 : (data.samples.length * 1000) / bytesPerSecond;
}

/**
 * The samples of a WAV in the format that encodeWav writes, 16-bit mono PCM, at the sample rate
 * given, whatever chunks come before them; null for a WAV in another format, and for bytes that are
 * no WAV.
 */
export function findWavPcm(bytes: Uint8Array, sampleRate: number): Uint8Array | null {
  const found = findMonoWavPcm(bytes);
  return found?.sampleRate === sampleRate ? found.pcm : null;
}

/** The samples of a WAV of 16-bit mono PCM, and the rate they were sampled at. */
export interface MonoWavPcm {
  readonly pcm: Uint8Array;
  /** In hertz. */
  readonly sampleRate: number;
}

/**
 * The samples of a WAV in the format that encodeWav writes, 16-bit mono PCM, at whatever sample
 * rate, whatever chunks come before them; null for a WAV in another format, and for bytes that are
 * no WAV.
 */
export function findMonoWavPcm(bytes: Uint8Array): MonoWavPcm | null {
  const data = findWavData(bytes);
  const format = data?.format ?? null;
  if (data === null || !isMono16BitPcm(format)) {
    return null;
  }
  return { pcm: data.samples, sampleRate: format.sampleRate };
}

/**
 * True when the format is the one that encodeWav writes, 16-bit mono PCM, which is how the voices
 * speak; false for another format, and for a WAV with no format chunk, which is null.
 */
export function isMono16BitPcm(format: WavFormat | null): format is WavFormat {
  return (
    format?.code === PCM_FORMAT &&
    format.channels === CHANNELS &&
    format.bitsPerSample === BITS_PER_SAMPLE
  );
}

/** What a WAV's format chunk says. */
export interface WavFormat {
  /** 1 for PCM. */
  readonly code: number;
  readonly channels: number;
  readonly sampleRate: number;
  /** How many bytes of samples make a second. */
  readonly bytesPerSecond: number;
  readonly bitsPerSample: number;
}

/** Where a WAV's samples begin among its first bytes, and what is known of them by then. */
export interface WavLayout {
  /** Null when the format chunk is missing. */
  readonly format: WavFormat | null;
  /** Where the first sample is: the bytes before it are the header. */
  readonly dataOffset: number;
  /**
   * How many bytes of samples the data chunk says it holds, which is 0xffffffff when a streamed
   * WAV leaves it open. Fewer may come, and more may follow, as chunks after the samples.
   */
  readonly dataBytes: number;
}

/** What has come of a WAV's data chunk among its first bytes. */
interface WavData {
  /** The bytes of samples that have come. */
  readonly samples: Uint8Array;
  /** Null when the format chunk is missing. */
  readonly format: WavFormat | null;
}

/** The bytes that open a WAV: RIFF, the size of the file, and WAVE. The chunks come after. */
const RIFF_HEADER_BYTES = 12;

/** The four characters at the offset, which name a chunk, or tell that the bytes are a WAV. */
function readId(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}

/**
 * Whether the bytes can already be told to be no WAV, which the first 12 of a WAV show: fewer than
 * that may still become one, so they are not told so.
 */
export function isNoWav(bytes: Uint8Array): boolean {
  return (
    bytes.length >= RIFF_HEADER_BYTES &&
    (readId(bytes, 0) !== 'RIFF' || readId(bytes, 8) !== 'WAVE')
  );
}

/**
 * Finds where the data chunk's samples begin among a WAV's first bytes, or null before its header
 * is whole, and for bytes that are no WAV. Whatever chunks come before the samples, it walks them.
 */
export function findWavLayout(bytes: Uint8Array): WavLayout | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < RIFF_HEADER_BYTES || isNoWav(bytes)) {
    return null;
  }
  let format: WavFormat | null = null;
  let offset = RIFF_HEADER_BYTES;
  while (offset + 8 <= bytes.length) {
    const id = readId(bytes, offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'data') {
      return { format, dataOffset: body, dataBytes: size };
    }
    if (id === 'fmt ' && body + FORMAT_CHUNK_BYTES <= bytes.length) {
      format = {
        code: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bytesPerSecond: view.getUint32(body + 8, true),
        bitsPerSample: view.getUint16(body + 14, true),
      };
    }
    // Chunks are padded to an even size.
    offset = body + size + (size % 2);
  }
  return null;
}

/**
 * Finds the data chunk among a WAV's first bytes, or null before it. A streamed WAV's header leaves
 * its sizes open, so the samples are those after the data chunk's header, up to its declared size.
 */
function findWavData(bytes: Uint8Array): WavData | null {
  const layout = findWavLayout(bytes);
  if (layout === null) {
    return null;
  }
  const { format, dataOffset, dataBytes } = layout;
  return {
    samples: bytes.subarray(
      dataOffset,
      dataOffset + Math.min(dataBytes, bytes.length - dataOffset),
    ),
    format,
  };
}

/** Writes ASCII text into the header in place, so there is nothing to return. */
function writeAscii(view: DataView, offset: number, text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    view.setUint8(offset + index, text.charCodeAt(index));
  }
}
