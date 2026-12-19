import { encodeWav } from './wav.ts';

/**
 * A 16-bit mono WAV as a voice's server streams it, for the tests: its header leaves the RIFF and
 * data sizes open, as they are not known yet.
 */
export function makeStreamedWav(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const wav = encodeWav(pcm, sampleRate);
  const header = new DataView(wav.buffer);
  header.setUint32(4, 0xff_ff_ff_ff, true);
  header.setUint32(40, 0xff_ff_ff_ff, true);
  return wav;
}
