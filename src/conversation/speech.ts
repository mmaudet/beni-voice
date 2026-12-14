import { isPlayableWav } from '../audio/wav.ts';
import { describeError } from '../errors.ts';
import type { SessionLanguage } from './language.ts';
import type { SpeechPiece, Synthesis, VoiceProvider } from './ports.ts';

/** Why a voice that ended without a single sample could not speak. */
export const NO_AUDIO = 'gave no audio';

/**
 * Asks the voice for the text's audio, until the signal, if given, aborts the request. A voice that
 * throws breaks its contract: its throw ends its pieces as a failure, so that the next voice still
 * gets its turn.
 */
export async function* askForSpeech(
  voice: VoiceProvider,
  text: string,
  language: SessionLanguage,
  signal?: AbortSignal,
): AsyncGenerator<SpeechPiece> {
  try {
    yield* voice.synthesize(text, language, signal);
  } catch (error: unknown) {
    yield { ok: false, error: describeError(error) };
  }
}

/** Gathers a voice's pieces into its whole WAV, or gives the failure that ended them. */
export async function gatherSpeech(pieces: AsyncIterable<SpeechPiece>): Promise<Synthesis> {
  const received: Uint8Array[] = [];
  for await (const piece of pieces) {
    if (!piece.ok) {
      return piece;
    }
    received.push(piece.bytes);
  }
  const wav = joinPieces(received);
  return isPlayableWav(wav) ? { ok: true, wav } : { ok: false, error: NO_AUDIO };
}

/** Joins a voice's pieces, in order, into one run of bytes. */
export function joinPieces(pieces: readonly Uint8Array[]): Uint8Array {
  const whole = new Uint8Array(pieces.reduce((length, piece) => length + piece.length, 0));
  let offset = 0;
  for (const piece of pieces) {
    whole.set(piece, offset);
    offset += piece.length;
  }
  return whole;
}
