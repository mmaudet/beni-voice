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

/** How long Gradium may take, past which the voice gives up. */
export interface GradiumLimits {
  /** How long Gradium may take to send the first samples, before the next voice speaks instead. */
  readonly firstSamplesLimitMs: number;
  /** How long Gradium may then go without sending more of the audio. */
  readonly pieceGapLimitMs: number;
  /** How long the whole audio may take, or null for no limit. */
  readonly wholeLimitMs: number | null;
}

export interface GradiumVoiceOptions extends GradiumLimits {
  /** Base URL of Gradium's API, such as https://eu.api.gradium.ai/api. */
  readonly url: string;
  /** The key to Gradium's API. It must never reach a log, an error message or the terminal. */
  readonly apiKey: string;
  /** Gradium's voice id for each session language. */
  readonly voices: VoicesByLanguage;
  /** Aborting it cancels any synthesis. */
  readonly signal: AbortSignal;
}

type GradiumLimit = 'first samples' | 'piece gap' | 'whole';

interface LimitReached {
  readonly limit: GradiumLimit;
  readonly ms: number;
}

/**
 * Synthesizes WAV with Gradium's text-to-speech API, one request per text, and passes the audio on
 * as it arrives: the first piece holds the header and the first samples.
 */
export function makeGradiumVoice(options: GradiumVoiceOptions): VoiceProvider {
  const endpoint = makeServiceUrl(options.url, 'speech/tts');
  return {
    name: 'gradium',
    async *synthesize(text: string, language: SessionLanguage): AsyncGenerator<SpeechPiece> {
      const request = new AbortController();
      const reached: { current: LimitReached | null } = { current: null };
      const armLimit = (limit: GradiumLimit, ms: number): NodeJS.Timeout =>
        setTimeout(() => {
          reached.current = { limit, ms };
          request.abort();
        }, ms);
      let pieceTimer = armLimit('first samples', options.firstSamplesLimitMs);
      const wholeTimer =
        options.wholeLimitMs === null ? null : armLimit('whole', options.wholeLimitMs);
      /** Gives Gradium the gap limit again for its next piece; rearming a timer cannot fail. */
      const allowNextPiece = (): void => {
        clearTimeout(pieceTimer);
        pieceTimer = armLimit('piece gap', options.pieceGapLimitMs);
      };
      let started = false;
      try {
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
          signal: AbortSignal.any([options.signal, request.signal]),
        });
        if (!isSuccess(response.status)) {
          const body = await readJson(response);
          yield { ok: false, error: describeRefusal(response.status, body, options.apiKey) };
          return;
        }
        if (response.body === null) {
          yield { ok: false, error: NO_WAV_AUDIO };
          return;
        }
        const body: AsyncIterable<unknown> = response.body;
        let firstBytes: Uint8Array = new Uint8Array();
        for await (const chunk of body) {
          const bytes = toBytes(chunk);
          if (started) {
            allowNextPiece();
            yield { ok: true, bytes };
            continue;
          }
          firstBytes = Buffer.concat([firstBytes, bytes]);
          if (isPlayableWav(firstBytes)) {
            started = true;
            allowNextPiece();
            yield { ok: true, bytes: firstBytes };
          }
        }
        // A stream cut short may end right after the header.
        if (!started) {
          yield { ok: false, error: NO_WAV_AUDIO };
        }
      } catch (error: unknown) {
        yield { ok: false, error: describeFailure(error, reached.current, started) };
      } finally {
        clearTimeout(pieceTimer);
        if (wholeTimer !== null) {
          clearTimeout(wholeTimer);
        }
        // Ends the request when the reader stops before the end of the audio.
        request.abort();
      }
    },
  };
}

const NO_WAV_AUDIO = 'Gradium answered without WAV audio';

/**
 * A chunk of a fetched body, which the Fetch standard makes bytes, though its types do not say
 * so.
 */
function toBytes(chunk: unknown): Uint8Array {
  if (!(chunk instanceof Uint8Array)) {
    throw new TypeError('a chunk of the response is not bytes');
  }
  return chunk;
}

/** Why the audio stopped: the limit Gradium went past, or the error, before or after it began. */
function describeFailure(error: unknown, reached: LimitReached | null, started: boolean): string {
  if (reached === null) {
    return started
      ? `Gradium stopped sending audio: ${describeError(error)}`
      : `Gradium did not answer: ${describeError(error)}`;
  }
  const seconds = String(reached.ms / 1000);
  switch (reached.limit) {
    case 'first samples':
      return `Gradium sent no audio within ${seconds} s`;
    case 'piece gap':
      return `Gradium sent nothing for ${seconds} s`;
    case 'whole':
      return `Gradium ${describeTimeout(reached.ms)}`;
  }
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
