import type { SessionLanguage, VoicesByLanguage } from '../conversation/language.ts';
import type { SpeechPiece, VoiceProvider } from '../conversation/ports.ts';
import { makeServiceUrl } from '../http.ts';
import { isRecord } from '../json.ts';
import { makeRequestSignal } from './abort-signals.ts';
import { fetchSpeechPieces, type SpeechLimits } from './speech-stream.ts';

/** The model that the documentation of Gradium's speech endpoint gives as its default. */
const MODEL = 'default';

/** How much of the key's end to hide too, as some APIs echo the end of a key they refuse. */
const KEY_END_LENGTH = 4;

export interface GradiumVoiceOptions {
  /** Base URL of Gradium's API, such as https://eu.api.gradium.ai/api. */
  readonly url: string;
  /** The key to Gradium's API. It must never reach a log, an error message or the terminal. */
  readonly apiKey: string;
  /** Gradium's voice id for each session language. */
  readonly voices: VoicesByLanguage;
  readonly limits: SpeechLimits;
  /** Aborting it cancels any synthesis. */
  readonly signal: AbortSignal;
}

/**
 * Synthesizes WAV with Gradium's text-to-speech API, one request per text, and passes the audio on
 * as it arrives: the first piece holds the header and the first samples.
 */
export function makeGradiumVoice(options: GradiumVoiceOptions): VoiceProvider {
  const endpoint = makeServiceUrl(options.url, 'speech/tts');
  return {
    name: 'gradium',
    synthesize: (
      text: string,
      language: SessionLanguage,
      signal?: AbortSignal,
    ): AsyncIterable<SpeechPiece> =>
      fetchSpeechPieces(
        endpoint,
        {
          method: 'POST',
          headers: { 'x-api-key': options.apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text,
            voice_id: options.voices[language],
            model_name: MODEL,
            output_format: 'wav',
            only_audio: true,
          }),
        },
        {
          service: 'Gradium',
          limits: options.limits,
          findRefusalReason: (body) => findRefusalReason(body, options.apiKey),
          signal: makeRequestSignal(options.signal, signal),
          busyRetryMs: null,
        },
      ),
  };
}

/**
 * The reason in a refusal's body, such as {"detail": "Invalid or expired API key"}, with the key
 * hidden in case Gradium ever echoes it, or null when the body gives none.
 */
function findRefusalReason(body: unknown, apiKey: string): string | null {
  if (!isRecord(body) || typeof body.detail !== 'string') {
    return null;
  }
  return body.detail.replaceAll(apiKey, '…').replaceAll(apiKey.slice(-KEY_END_LENGTH), '…');
}
