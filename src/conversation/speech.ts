import { isPlayableWav } from '../audio/wav.ts';
import type { SpeechPiece, Synthesis } from './ports.ts';

/** Why a voice that ended without a single sample could not speak. */
const NO_AUDIO = 'gave no audio';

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

function joinPieces(pieces: readonly Uint8Array[]): Uint8Array {
  const whole = new Uint8Array(pieces.reduce((length, piece) => length + piece.length, 0));
  let offset = 0;
  for (const piece of pieces) {
    whole.set(piece, offset);
    offset += piece.length;
  }
  return whole;
}
