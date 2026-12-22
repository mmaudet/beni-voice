import { joinBytes } from './join-bytes.ts';
import { fromDbfs } from './level.ts';
import { findWavLayout, isMono16BitPcm } from './wav.ts';

/**
 * What counts as silence at the end of a voice's audio: a sample of at most this level, in dBFS,
 * which is 65 of 32768. It was measured on 2026-12-21 with the local Phonon, on 24 renderings of 8
 * fixed French sentences, and with say, on 10 renderings of 8 French sentences by Thomas and 2
 * English ones by Samantha, at 22050 Hz:
 * - Neither voice starts with silence: a sound is there within 4 ms.
 * - Phonon's last syllable fades from -40 to -54 dBFS in 17 to 71 ms. Then comes a hiss, whose
 *   peaks are at most -47.5 dBFS 60 ms after the last sample over -40 dBFS, -54.2 after 100 ms,
 *   -57.4 after 150 ms and -61.1 after 250 ms, down to a constant offset of -3, which is -80.8
 *   dBFS. A level near -81 dBFS finds no end to the voice, and even -72 dBFS leaves "Je t'écoute.",
 *   which the voice says in 0.6 s of its 1.76 s, at 0.84 to 0.93 s.
 * - say's last syllable fades from -40 to -54 dBFS in 2 to 19 ms. Then come 0.18 to 0.21 s of
 *   silence, whose peaks are at most 24 (-62.7 dBFS) and mostly 3 (-80.8 dBFS).
 * - Under -54 dBFS, Phonon's audio ends with 0.26 to 1.13 s, which is 1.12 to 1.13 s for "Je
 *   t'écoute.", and say's with 0.18 to 0.21 s.
 * So -54 dBFS is above Phonon's hiss from 100 ms after its voice, 27 dB above its offset and 8 dB
 * above the loudest peak of say's silence, and the last syllable of each voice counts as sound until
 * it has faded to it. The 50 ms that are kept make "Je t'écoute." last 0.68 to 0.69 s.
 *
 * Gradium was not measured: what its audio ends with that is louder than this is kept whole.
 */
export const SILENCE_LEVEL_DBFS = -54;

/** How much of the silence that ends a voice's audio is kept, at most, in milliseconds. */
export const KEPT_SILENCE_MS = 50;

const BYTES_PER_SAMPLE = 2;

/** The amplitude that a sample must be over to be a sound: 65.4, so that 65 is silence and 66 not. */
const SILENCE_AMPLITUDE = fromDbfs(SILENCE_LEVEL_DBFS);

/**
 * Cuts the silence that ends a voice's audio, which comes in pieces of any size, down to
 * KEPT_SILENCE_MS. The audio is a WAV of 16-bit mono PCM, as the voices give it; the bytes of any
 * other audio go on as they are, and so does the audio of a WAV with something after its samples.
 *
 * It holds what it cannot judge yet, and nothing else: the header, until the data chunk begins; a
 * half sample, until its other half comes; and a run of silence after a sound, until a sound follows
 * it, which sends it on whole, or the audio ends, which keeps its first KEPT_SILENCE_MS. Every
 * sound goes on at once, and so does the silence before the first sound: an audio with no sound at
 * all is not cut. The header is left as it came, so it says more samples than the audio may be left
 * with, as it does for any audio that ends early: the readers take the samples that are there.
 *
 * What it hands out is the same bytes, however the audio is cut into pieces.
 */
export class SilentEndCutter {
  /** The bytes of the header that came, until the data chunk begins. */
  #header: Uint8Array = new Uint8Array(0);
  #stage: 'header' | 'cutting' | 'passing' = 'header';
  /** The sample rate of the audio, in hertz, once its header is known. */
  #sampleRate = 0;
  /** How many bytes of silence the end of the audio keeps at most. */
  #keptBytes = 0;
  /** How many bytes of samples the header says are still to come. */
  #samplesToCome = 0;
  /** Whether a sound has come, after which the silence is held. */
  #heardSound = false;
  /** The run of silence that follows the last sound that came, as the pieces it came in. */
  #silence: Uint8Array[] = [];
  /** The first byte of a sample whose other byte has not come, or null. */
  #halfSample: number | null = null;

  /** Hands out the bytes that go on now: those of the piece, less what is held, and what was held. */
  push(piece: Uint8Array): Uint8Array {
    if (this.#stage === 'passing') {
      return piece;
    }
    if (this.#stage === 'header') {
      return this.#readHeader(piece);
    }
    return this.#cutSamples(piece);
  }

  /**
   * How many milliseconds of audio it holds back: the run of silence that waits for a sound, or for
   * the end of the audio. With what it has handed out, this is all the audio that has come.
   */
  computeHeldMs(): number {
    const heldBytes = this.#silence.reduce((total, part) => total + part.length, 0);
    return heldBytes === 0
      ? 0
      : (Math.floor(heldBytes / BYTES_PER_SAMPLE) * 1000) / this.#sampleRate;
  }

  /** For when the audio has ended: hands out the end of what is held, the silence cut to its limit. */
  end(): Uint8Array {
    if (this.#stage !== 'cutting') {
      return this.release();
    }
    // The half sample comes after the silence that is held, as it came after it.
    const held = this.#halfSample === null ? [] : [Uint8Array.of(this.#halfSample)];
    const tail = joinBytes([...this.#silence, ...held]);
    this.#passFromNowOn();
    return tail.length <= this.#keptBytes ? tail : tail.subarray(0, this.#keptBytes);
  }

  /**
   * For when the voice fails: hands out everything that is held, whole, as it came, and has what
   * follows go on as it is. What the voice said before its failure is then all there.
   */
  release(): Uint8Array {
    const held = this.#halfSample === null ? [] : [Uint8Array.of(this.#halfSample)];
    const everything = joinBytes([this.#header, ...this.#silence, ...held]);
    this.#passFromNowOn();
    return everything;
  }

  /**
   * Has everything that comes go on as it is, and drops what is held, which the caller has handed
   * out, or leaves out as the end of the audio.
   */
  #passFromNowOn(): void {
    this.#header = new Uint8Array(0);
    this.#stage = 'passing';
    this.#silence = [];
    this.#halfSample = null;
  }

  #readHeader(piece: Uint8Array): Uint8Array {
    const header = joinBytes([this.#header, piece]);
    const layout = findWavLayout(header);
    if (layout === null) {
      this.#header = header;
      return new Uint8Array(0);
    }
    const { format, dataOffset, dataBytes } = layout;
    if (!isMono16BitPcm(format) || format.sampleRate <= 0) {
      this.#passFromNowOn();
      return header;
    }
    this.#header = new Uint8Array(0);
    this.#stage = 'cutting';
    this.#sampleRate = format.sampleRate;
    this.#keptBytes = Math.floor((format.sampleRate * KEPT_SILENCE_MS) / 1000) * BYTES_PER_SAMPLE;
    this.#samplesToCome = dataBytes;
    return joinBytes([
      header.subarray(0, dataOffset),
      this.#cutSamples(header.subarray(dataOffset)),
    ]);
  }

  #cutSamples(piece: Uint8Array): Uint8Array {
    const samples = piece.subarray(0, Math.min(piece.length, this.#samplesToCome));
    this.#samplesToCome -= samples.length;
    const cut = this.#cutWholeSamples(samples);
    if (samples.length === piece.length) {
      return cut;
    }
    // Something follows the samples that the header declares, as a chunk: audio that does not end
    // with its samples is left as it is, so that everything held goes on, whole, before it.
    return joinBytes([cut, this.release(), piece.subarray(samples.length)]);
  }

  #cutWholeSamples(samples: Uint8Array): Uint8Array {
    let bytes = samples;
    if (this.#halfSample !== null && samples.length > 0) {
      bytes = joinBytes([Uint8Array.of(this.#halfSample), samples]);
      this.#halfSample = null;
    }
    const wholeBytes = bytes.length - (bytes.length % BYTES_PER_SAMPLE);
    if (wholeBytes < bytes.length) {
      this.#halfSample = bytes[wholeBytes] ?? null;
    }
    let toCut = bytes.subarray(0, wholeBytes);
    // The silence before the first sound goes on at once, as every sound does.
    let beforeTheSound: Uint8Array = new Uint8Array(0);
    if (!this.#heardSound) {
      const first = findSound(toCut, 'first');
      if (first < 0) {
        return toCut;
      }
      this.#heardSound = true;
      beforeTheSound = toCut.subarray(0, first);
      toCut = toCut.subarray(first);
    }
    const last = findSound(toCut, 'last');
    if (last < 0) {
      if (toCut.length > 0) {
        this.#silence.push(toCut);
      }
      return beforeTheSound;
    }
    const endOfSound = last + BYTES_PER_SAMPLE;
    // A sound follows the silence that was held, which goes on whole.
    const goingOn = joinBytes([beforeTheSound, ...this.#silence, toCut.subarray(0, endOfSound)]);
    const silenceThatFollows = toCut.subarray(endOfSound);
    this.#silence = silenceThatFollows.length > 0 ? [silenceThatFollows] : [];
    return goingOn;
  }
}

/**
 * Where the first or the last sound of the samples begins, in bytes from their start, or -1 when
 * none is louder than the silence.
 */
function findSound(samples: Uint8Array, which: 'first' | 'last'): number {
  const view = new DataView(samples.buffer, samples.byteOffset, samples.length);
  const isSound = (offset: number): boolean =>
    Math.abs(view.getInt16(offset, true)) > SILENCE_AMPLITUDE;
  if (which === 'first') {
    for (let offset = 0; offset < samples.length; offset += BYTES_PER_SAMPLE) {
      if (isSound(offset)) {
        return offset;
      }
    }
    return -1;
  }
  for (let offset = samples.length - BYTES_PER_SAMPLE; offset >= 0; offset -= BYTES_PER_SAMPLE) {
    if (isSound(offset)) {
      return offset;
    }
  }
  return -1;
}
