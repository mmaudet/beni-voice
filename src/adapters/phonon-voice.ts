import {
  LANGUAGE_NAMES,
  type SessionLanguage,
  type VoicesByLanguage,
} from '../conversation/language.ts';
import type { SpeechPiece, VoiceProvider, Warmth } from '../conversation/ports.ts';
import { gatherSpeech } from '../conversation/speech.ts';
import { fetchServiceAnswer, isSuccess, makeServiceUrl } from '../http.ts';
import { isRecord } from '../json.ts';
import { makeRequestSignal } from './abort-signals.ts';
import { fetchSpeechPieces, type SpeechLimits, type SpeechPiecesOptions } from './speech-stream.ts';

export interface PhononVoiceOptions {
  /** Base URL of the server's OpenAI-compatible API, such as http://127.0.0.1:8880/v1. */
  readonly url: string;
  /** Phonon's voice for French sessions: its server speaks the one language of its model. */
  readonly voices: Pick<VoicesByLanguage, 'fr'>;
  readonly limits: SpeechLimits;
  /** Aborting it cancels any synthesis. */
  readonly signal: AbortSignal;
}

/** How long the server may take to list its model's languages. */
const MODELS_TIMEOUT_MS = 2_000;

/**
 * The short French text that warms the server, at the startup check and while the presenter
 * speaks; nobody hears it.
 */
const WARM_UP_TEXT = 'Bonjour.';

/** How long the warm-up may take in all, even on the Mac, where answers have no such limit. */
const WARM_UP_WHOLE_LIMIT_MS = 5_000;

/**
 * How long an answer waits before asking the server again while it is busy. On 2026-12-18, a server
 * that a client had given up on refused the next request for 0.04 to 1.1 s, until it had rendered
 * the piece of audio under way.
 */
const BUSY_RETRY_MS = 100;

/** Phonon's voice, which always has a server to keep warm. */
export interface PhononVoice extends VoiceProvider {
  keepWarm(): Promise<Warmth>;
}

/**
 * Synthesizes WAV with Phonon's server, one request per text, and passes the audio on as it
 * arrives: the first piece holds the header and the first samples. Phonon speaks only French here.
 *
 * The server says one text at a time, and refuses any other while it says one, with HTTP 429, even
 * for a while after its client gave up on it. So a synthesis asked during the warm-up waits for the
 * warm-up to end, which its limits bound, then asks the server again while it is busy, until the
 * limit of the first samples; and a warm-up asked during another shares it.
 */
export function makePhononVoice(options: PhononVoiceOptions): PhononVoice {
  const endpoint = makeServiceUrl(options.url, 'audio/speech');
  const fetchPieces = (
    text: string,
    request: Pick<SpeechPiecesOptions, 'limits' | 'signal' | 'busyRetryMs'>,
  ): AsyncIterable<SpeechPiece> =>
    fetchSpeechPieces(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: text, voice: options.voices.fr, response_format: 'wav' }),
      },
      { service: 'Phonon', findRefusalReason, ...request },
    );
  /**
   * Has the server say the warm-up's text, which nobody hears, within 5 s in all. A busy server is
   * warm already, so the warm-up does not ask it again.
   */
  const warmTheServer = async (): Promise<Warmth> => {
    const limits = { ...options.limits, wholeLimitMs: WARM_UP_WHOLE_LIMIT_MS };
    const speech = await gatherSpeech(
      fetchPieces(WARM_UP_TEXT, { limits, signal: options.signal, busyRetryMs: null }),
    );
    return speech.ok ? { ok: true } : { ok: false, error: speech.error };
  };
  /** The warm-up under way, or null. */
  let warmUpUnderWay: Promise<Warmth> | null = null;
  return {
    name: 'phonon',
    async *synthesize(
      text: string,
      language: SessionLanguage,
      signal?: AbortSignal,
    ): AsyncGenerator<SpeechPiece> {
      const problem = findLanguageProblem(language);
      if (problem !== null) {
        yield { ok: false, error: `Phonon is off, as ${problem}` };
        return;
      }
      const requestSignal = makeRequestSignal(options.signal, signal);
      if (warmUpUnderWay !== null) {
        await waitUntilEndedOrAborted(warmUpUnderWay, requestSignal);
      }
      // Once aborted, the request fails at once, without reaching the server.
      yield* fetchPieces(text, {
        limits: options.limits,
        signal: requestSignal,
        busyRetryMs: BUSY_RETRY_MS,
      });
    },
    keepWarm: async (): Promise<Warmth> => {
      if (warmUpUnderWay !== null) {
        return warmUpUnderWay;
      }
      const warming = warmTheServer();
      warmUpUnderWay = warming;
      try {
        return await warming;
      } finally {
        warmUpUnderWay = null;
      }
    },
  };
}

/**
 * Waits until the warm-up has ended, whether it warmed the server or not, or until the signal
 * aborts the wait, whichever comes first. A warm-up gives its failure as its outcome, so the wait
 * cannot fail.
 */
async function waitUntilEndedOrAborted(
  warmUp: Promise<Warmth>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return;
  }
  const aborted = Promise.withResolvers<undefined>();
  const endTheWait = (): void => {
    aborted.resolve(undefined);
  };
  signal.addEventListener('abort', endTheWait, { once: true });
  try {
    await Promise.race([warmUp, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', endTheWait);
  }
}

/** What keeps Phonon from speaking, by what the presenter can do about it. */
export type PhononProblemKind =
  /** The session is not in French, the one language of Phonon's model here. */
  | 'language'
  /** Nothing answered at the server's URL in time. */
  | 'no answer'
  /** What answered is not a server of Phonon's French model. */
  | 'not phonon'
  /** The server could not say a short text, such as for a voice it does not have. */
  | 'cannot speak';

export interface PhononProblem {
  readonly kind: PhononProblemKind;
  /** Why, such as "it speaks only French here, and the session is in English". */
  readonly reason: string;
}

/**
 * Checks that Phonon can speak in the session: its server answers, speaks French, and says a short
 * text with the configured voice, which warms it too. Returns why Phonon cannot speak, or null.
 */
export async function fetchPhononProblem(
  options: PhononVoiceOptions,
  language: SessionLanguage,
): Promise<PhononProblem | null> {
  const languageProblem = findLanguageProblem(language);
  if (languageProblem !== null) {
    return { kind: 'language', reason: languageProblem };
  }
  const server = `its server at ${options.url}`;
  const answer = await fetchServiceAnswer(
    makeServiceUrl(options.url, 'models'),
    { method: 'GET' },
    { signal: options.signal, timeoutMs: MODELS_TIMEOUT_MS, service: server },
  );
  if (!answer.ok) {
    return { kind: 'no answer', reason: answer.error };
  }
  const languages = findModelLanguages(answer.body);
  if (!isSuccess(answer.status) || languages === null) {
    const status = `HTTP ${String(answer.status)}`;
    return { kind: 'not phonon', reason: `${server} did not list its languages (${status})` };
  }
  if (!languages.includes('fr')) {
    return { kind: 'not phonon', reason: `${server} speaks ${languages.join(', ')}, not fr` };
  }
  const warmth = await makePhononVoice(options).keepWarm();
  return warmth.ok
    ? null
    : { kind: 'cannot speak', reason: `it could not say a short text: ${warmth.error}` };
}

/**
 * Why Phonon cannot speak in the session, or null when it can: its server speaks the one language
 * of its model, French here.
 */
function findLanguageProblem(language: SessionLanguage): string | null {
  return language === 'fr'
    ? null
    : `it speaks only French here, and the session is in ${LANGUAGE_NAMES[language]}`;
}

/** The languages of the model in a list of models of OpenAI's API, or null when it has none. */
function findModelLanguages(body: unknown): string[] | null {
  const listed: unknown = isRecord(body) ? body.data : null;
  if (!Array.isArray(listed)) {
    return null;
  }
  const models: readonly unknown[] = listed;
  const languages = models.flatMap((model): string[] => {
    const codes: unknown = isRecord(model) ? model.languages : null;
    if (!Array.isArray(codes)) {
      return [];
    }
    const values: readonly unknown[] = codes;
    return values.filter((code) => typeof code === 'string');
  });
  return languages.length === 0 ? null : languages;
}

/** The reason in an error body of OpenAI's API, such as {"error": {"message": "input is empty"}}. */
function findRefusalReason(body: unknown): string | null {
  return isRecord(body) && isRecord(body.error) && typeof body.error.message === 'string'
    ? body.error.message
    : null;
}
