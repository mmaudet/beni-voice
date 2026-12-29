import { computeDurationMs } from '../conversation/durations.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type {
  SilentInferenceWait,
  Transcriber,
  Transcription,
  WarmPeriod,
} from '../conversation/ports.ts';
import { describeError } from '../errors.ts';
import { fetchServiceAnswer, isSuccess, makeServiceUrl, type ServiceAnswer } from '../http.ts';

const HEALTH_TIMEOUT_MS = 2_000;
// The service opens its warm period and answers at once.
const KEEP_WARM_TIMEOUT_MS = 2_000;
// Transcribing two minutes of audio, the service's limit, takes a few seconds; a service that
// takes longer is stuck.
const TRANSCRIPTION_TIMEOUT_MS = 30_000;
// What a service without the warm route answers, such as another OpenAI-compatible one.
const NO_WARM_ROUTE_STATUSES: ReadonlySet<number> = new Set([404, 405]);
// The metric of the Server-Timing header in which the service tells of the last silent inference
// that it ran: `dur`, how many milliseconds it lasted, and `started-at`, when it began, in
// milliseconds since the epoch (see the transcription service in the README).
const SILENT_INFERENCE_METRIC = 'silent-inference';
const MILLISECONDS = /^\d+(?:\.\d+)?$/;

export interface TranscriptionClientOptions {
  /** Base URL of a service with an OpenAI-compatible transcription endpoint. */
  readonly url: string;
  /** Aborting it cancels any request. */
  readonly signal: AbortSignal;
  /**
   * The time it is, in milliseconds since the epoch, as a transcription request is sent: the
   * wall clock's, which the service reads too. The tests fix it.
   */
  readonly now?: () => number;
}

export type ServiceHealth = { readonly ok: true } | { readonly ok: false; readonly error: string };

export function makeTranscriptionClient(options: TranscriptionClientOptions): Transcriber {
  const transcriptionsEndpoint = makeServiceUrl(options.url, 'v1/audio/transcriptions');
  const warmEndpoint = makeServiceUrl(options.url, 'warm');
  const now = options.now ?? (() => Date.now());

  /** Posts to the service and reads its JSON answer, unless the session ends or time runs out. */
  const fetchAnswer = (
    endpoint: URL,
    body: FormData | null,
    timeoutMs: number,
  ): Promise<ServiceAnswer> =>
    fetchServiceAnswer(
      endpoint,
      { method: 'POST', body },
      {
        signal: options.signal,
        timeoutMs,
        service: `the transcription service at ${options.url}`,
      },
    );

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
      const sentAtMs = now();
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
      const silentInference = findSilentInferenceWait(answer.headers, sentAtMs);
      return silentInference === null
        ? { ok: true, text: answer.body.text }
        : { ok: true, text: answer.body.text, silentInference };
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

/**
 * Works out how long the request waited for the silent inference that the service tells of, or
 * null when the service tells of none, as an older service or another one does not.
 *
 * The service takes one request at a time, so a request that comes during a silent inference
 * waits for it to end, and the service cannot see when the request came: only the client knows
 * when it sent it. The two read one wall clock, to the millisecond, as they run on one Mac (the
 * service listens on its loopback interface only), where the monotonic clocks of two processes
 * have no common origin. The wait is the part of the silent inference that came after the request
 * was sent: none when it was over by then, all of it when it began after, as the service was busy
 * with another request, and what is left of it otherwise. It counts the milliseconds that the
 * client takes to put the request on the wire, and it is that of the last silent inference only.
 */
function findSilentInferenceWait(headers: Headers, sentAtMs: number): SilentInferenceWait | null {
  const serverTiming = headers.get('server-timing');
  if (serverTiming === null) {
    return null;
  }
  for (const metric of serverTiming.split(',')) {
    const [name, ...parameters] = metric.split(';').map((part) => part.trim());
    if (name !== SILENT_INFERENCE_METRIC) {
      continue;
    }
    const lastedMs = readMilliseconds(parameters, 'dur');
    const startedAtMs = readMilliseconds(parameters, 'started-at');
    if (lastedMs === null || startedAtMs === null) {
      return null;
    }
    const waitedMs = computeDurationMs(sentAtMs, startedAtMs + lastedMs);
    return {
      waitedMs: Math.min(Math.round(lastedMs), Math.max(0, waitedMs)),
      lastedMs: Math.round(lastedMs),
    };
  }
  return null;
}

/** The value of a parameter of a Server-Timing metric that is a number of milliseconds, if it is. */
function readMilliseconds(parameters: readonly string[], name: string): number | null {
  for (const parameter of parameters) {
    const [key, value] = parameter.split('=').map((part) => part.trim());
    if (key === name && value !== undefined && MILLISECONDS.test(value)) {
      return Number(value);
    }
  }
  return null;
}
