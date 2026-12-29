import type { Transcription } from './ports.ts';

/**
 * A transcription that succeeded, as a service that tells of no silent inference and no memory
 * gives it, such as an older one. The conversation reads the text only. Each test that needs one
 * makes it here, so that a field added to a transcription is one edit.
 */
export function makeTranscription(text: string): Transcription {
  return { ok: true, text, silentInference: null, memoryBroughtBack: null };
}
