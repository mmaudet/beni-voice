import {
  LANGUAGE_NAMES,
  type SessionLanguage,
  type VoicesByLanguage,
} from '../conversation/language.ts';
import type { SpeechPiece, VoiceProvider } from '../conversation/ports.ts';
import { isRecord } from '../json.ts';
import { makeServiceUrl } from './http.ts';
import { fetchSpeechPieces, type SpeechLimits } from './speech-stream.ts';

export interface PhononVoiceOptions {
  /** Base URL of the server's OpenAI-compatible API, such as http://127.0.0.1:8880/v1. */
  readonly url: string;
  /** Phonon's voice for French sessions: its server speaks the one language of its model. */
  readonly voices: Pick<VoicesByLanguage, 'fr'>;
  readonly limits: SpeechLimits;
  /** Aborting it cancels any synthesis. */
  readonly signal: AbortSignal;
}

/**
 * Synthesizes WAV with Phonon's server, one request per text, and passes the audio on as it
 * arrives: the first piece holds the header and the first samples. Phonon speaks only French here.
 */
export function makePhononVoice(options: PhononVoiceOptions): VoiceProvider {
  const endpoint = makeServiceUrl(options.url, 'audio/speech');
  return {
    name: 'phonon',
    async *synthesize(text: string, language: SessionLanguage): AsyncGenerator<SpeechPiece> {
      const problem = findPhononProblem(language);
      if (problem !== null) {
        yield { ok: false, error: `Phonon is off, as ${problem}` };
        return;
      }
      yield* fetchSpeechPieces(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ input: text, voice: options.voices.fr, response_format: 'wav' }),
        },
        { service: 'Phonon', limits: options.limits, findRefusalReason, signal: options.signal },
      );
    },
  };
}

/**
 * Why Phonon cannot speak in the session, or null when it can. Phonon's server speaks the one
 * language of its model, French here.
 */
export function findPhononProblem(language: SessionLanguage): string | null {
  return language === 'fr'
    ? null
    : `it speaks only French here, and the session is in ${LANGUAGE_NAMES[language]}`;
}

/** The reason in an error body of OpenAI's API, such as {"error": {"message": "input is empty"}}. */
function findRefusalReason(body: unknown): string | null {
  return isRecord(body) && isRecord(body.error) && typeof body.error.message === 'string'
    ? body.error.message
    : null;
}
