import { isPlayableWav } from '../audio/wav.ts';
import { describeError } from '../errors.ts';
import type { SessionLanguage } from './language.ts';
import type { Clock, SpeechPiece, Synthesis, VoiceProvider } from './ports.ts';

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

/**
 * Passes a voice's pieces on until one comes after the given time: then the voice's request is
 * cancelled, and the pieces end with the failure. A voice that gives its audio in one piece, as say
 * does, is only checked once it has rendered it.
 */
export async function* takeUntil(
  pieces: AsyncIterable<SpeechPiece>,
  clock: Clock,
  endsAt: number,
  cancellation: AbortController,
  failure: string,
): AsyncGenerator<SpeechPiece> {
  for await (const piece of pieces) {
    if (piece.ok && clock.now() > endsAt) {
      cancellation.abort();
      yield { ok: false, error: failure };
      return;
    }
    yield piece;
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

/** A phrase rendered by the first voice of a chain that could, or why none could. */
export type RenderedPhrase =
  | { readonly ok: true; readonly voice: string; readonly wav: Uint8Array }
  | { readonly ok: false; readonly error: string };

/**
 * Renders the text in one WAV with the first voice of the chain that can speak it, and names that
 * voice. When none can, it says why in one line: each voice of the chain, and what it said.
 */
export async function renderPhrase(
  voices: readonly VoiceProvider[],
  text: string,
  language: SessionLanguage,
): Promise<RenderedPhrase> {
  const reasons: string[] = [];
  for (const voice of voices) {
    const speech = await gatherSpeech(askForSpeech(voice, text, language));
    if (speech.ok) {
      return { ok: true, voice: voice.name, wav: speech.wav };
    }
    reasons.push(`${voice.name}: ${speech.error}`);
  }
  return { ok: false, error: reasons.join('; ') };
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
