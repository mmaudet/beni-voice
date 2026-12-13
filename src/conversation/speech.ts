import type { SpeechPiece, Synthesis } from './ports.ts';

/** Gathers a voice's pieces into its whole WAV, or gives the failure that ended them. */
export async function gatherSpeech(pieces: AsyncIterable<SpeechPiece>): Promise<Synthesis> {
  const received: Uint8Array[] = [];
  for await (const piece of pieces) {
    if (!piece.ok) {
      return piece;
    }
    received.push(piece.bytes);
  }
  return { ok: true, wav: joinPieces(received) };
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
