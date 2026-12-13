import { isPlayableWav } from '../audio/wav.ts';
import type { SessionLanguage, VoicesByLanguage } from '../conversation/language.ts';
import type { SpeechPiece, VoiceProvider } from '../conversation/ports.ts';
import { describeError, describeTimeout } from '../errors.ts';
import { isRecord } from '../json.ts';
import { isSuccess, makeServiceUrl, readJson } from './http.ts';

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
  /** How long a synthesis may take before the next voice speaks instead. */
  readonly timeoutMs: number;
  /** Aborting it cancels any synthesis. */
  readonly signal: AbortSignal;
}

/** Synthesizes WAV with Gradium's text-to-speech API, one request per text. */
export function makeGradiumVoice(options: GradiumVoiceOptions): VoiceProvider {
  const endpoint = makeServiceUrl(options.url, 'speech/tts');
  return {
    name: 'gradium',
    async *synthesize(text: string, language: SessionLanguage): AsyncGenerator<SpeechPiece> {
      try {
        // The signal also covers the audio, which Gradium streams as it renders it.
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'x-api-key': options.apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text,
            voice_id: options.voices[language],
            model_name: MODEL,
            output_format: 'wav',
            only_audio: true,
          }),
          signal: AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]),
        });
        if (!isSuccess(response.status)) {
          const body = await readJson(response);
          yield { ok: false, error: describeRefusal(response.status, body, options.apiKey) };
          return;
        }
        const wav = new Uint8Array(await response.arrayBuffer());
        // A stream cut short may end right after the header.
        yield isPlayableWav(wav)
          ? { ok: true, bytes: wav }
          : { ok: false, error: 'Gradium answered without WAV audio' };
      } catch (error: unknown) {
        const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
        yield {
          ok: false,
          error: timedOut
            ? `Gradium ${describeTimeout(options.timeoutMs)}`
            : `Gradium did not answer: ${describeError(error)}`,
        };
      }
    },
  };
}

/**
 * Why Gradium refused: the reason in a body such as {"detail": "Invalid or expired API key"},
 * with the key hidden in case it ever echoes it, or else the status.
 */
function describeRefusal(status: number, body: unknown, apiKey: string): string {
  const code = `HTTP ${String(status)}`;
  if (!isRecord(body) || typeof body.detail !== 'string') {
    return `Gradium refused the request: ${code}`;
  }
  const reason = body.detail.replaceAll(apiKey, '…').replaceAll(apiKey.slice(-KEY_END_LENGTH), '…');
  return `Gradium refused the request: ${reason} (${code})`;
}
