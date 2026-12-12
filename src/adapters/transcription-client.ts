import type { SessionLanguage } from '../conversation/language.ts';
import type { Transcriber, Transcription, WarmPeriod } from '../conversation/ports.ts';
import { describeError } from '../errors.ts';

const HEALTH_TIMEOUT_MS = 2_000;
// The service opens its warm period and answers at once.
const KEEP_WARM_TIMEOUT_MS = 2_000;
// Transcribing two minutes of audio, the service's limit, takes a few seconds; a service that
// takes longer is stuck.
const TRANSCRIPTION_TIMEOUT_MS = 30_000;
// What a service without the warm route answers, such as another OpenAI-compatible one.
const NO_WARM_ROUTE_STATUSES: ReadonlySet<number> = new Set([404, 405]);

export interface TranscriptionClientOptions {
  /** Base URL of a service with an OpenAI-compatible transcription endpoint. */
  readonly url: string;
  /** Aborting it cancels any request. */
  readonly signal: AbortSignal;
}

export type ServiceHealth = { readonly ok: true } | { readonly ok: false; readonly error: string };

/** The service's answer, whatever its HTTP status, or why there was none. */
type ServiceAnswer =
  | { readonly ok: true; readonly status: number; readonly body: unknown }
  | { readonly ok: false; readonly error: string };

export function makeTranscriptionClient(options: TranscriptionClientOptions): Transcriber {
  const transcriptionsEndpoint = makeServiceUrl(options.url, 'v1/audio/transcriptions');
  const warmEndpoint = makeServiceUrl(options.url, 'warm');

  /** Posts to the service and reads its JSON answer, unless the session ends or time runs out. */
  const fetchAnswer = async (
    endpoint: URL,
    body: FormData | null,
    timeoutMs: number,
  ): Promise<ServiceAnswer> => {
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        body,
        signal: AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]),
      });
    } catch (error: unknown) {
      return {
        ok: false,
        error: `the transcription service at ${options.url} did not answer: ${describeError(error)}`,
      };
    }
    return { ok: true, status: response.status, body: await readJson(response) };
  };

  return {
    keepWarm: async (): Promise<WarmPeriod> => {
      const answer = await fetchAnswer(warmEndpoint, null, KEEP_WARM_TIMEOUT_MS);
      if (!answer.ok) {
        return answer;
      }
      if (NO_WARM_ROUTE_STATUSES.has(answer.status)) {
        return { ok: true, opened: false };
      }
      if (!isSuccess(answer.status)) {
        return { ok: false, error: describeRefusal(answer.status, answer.body) };
      }
      return { ok: true, opened: true };
    },
    transcribe: async (wav: Uint8Array, language: SessionLanguage): Promise<Transcription> => {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'question.wav');
      form.append('language', language);
      const answer = await fetchAnswer(transcriptionsEndpoint, form, TRANSCRIPTION_TIMEOUT_MS);
      if (!answer.ok) {
        return answer;
      }
      if (!isSuccess(answer.status)) {
        return { ok: false, error: describeRefusal(answer.status, answer.body) };
      }
      if (!hasText(answer.body)) {
        return { ok: false, error: 'the transcription service sent a response without text' };
      }
      return { ok: true, text: answer.body.text };
    },
  };
}

/** Asks the transcription service whether it is up and its model is loaded. */
export async function fetchTranscriptionHealth(url: string): Promise<ServiceHealth> {
  try {
    const response = await fetch(makeServiceUrl(url, 'health'), {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    return response.ok ? { ok: true } : { ok: false, error: `HTTP ${String(response.status)}` };
  } catch (error: unknown) {
    return { ok: false, error: describeError(error) };
  }
}

function makeServiceUrl(base: string, path: string): URL {
  return new URL(path, base.endsWith('/') ? base : `${base}/`);
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/** Why the service refused a request: the message of its error body, or else its status. */
function describeRefusal(status: number, body: unknown): string {
  return findErrorMessage(body) ?? `HTTP ${String(status)}`;
}

function hasText(body: unknown): body is { text: string } {
  return (
    typeof body === 'object' && body !== null && 'text' in body && typeof body.text === 'string'
  );
}

/** Reads the message of an OpenAI-style error body: {"error": {"message": "..."}}. */
function findErrorMessage(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('error' in body)) {
    return null;
  }
  const { error } = body;
  if (typeof error !== 'object' || error === null || !('message' in error)) {
    return null;
  }
  return typeof error.message === 'string' ? error.message : null;
}
