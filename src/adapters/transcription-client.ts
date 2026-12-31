import { computeDurationMs } from '../conversation/durations.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type {
  MemoryBroughtBack,
  SilentInferenceWait,
  Transcriber,
  Transcription,
  WarmPeriod,
} from '../conversation/ports.ts';
import { describeError } from '../errors.ts';
import {
  fetchServiceAnswer,
  isSuccess,
  makeServiceUrl,
  readDecimal,
  readServerTiming,
  readWholeNumber,
  type ServerTimingMetric,
  type ServiceAnswer,
} from '../http.ts';

// The service answers a health check and opens a warm period at once, unless it is running an idle
// inference, which it runs by default every 30 s outside a warm period, and which the request
// waits for, as it takes one request at a time. 10 s is longer than every idle inference that was
// measured but one: they lasted from 0.15 s to 8.26 s, and one lasted 14.57 s, in a pause that the
// measurement stopped when memory pressure level 4 lasted 5 s (see Idle inference in the README).
// A request that comes in the first D - 10 s of an idle inference of D seconds waits more than 10 s
// and times out. A service that is not listening still refuses the connection at once: only one
// that does not answer waits the 10 s.
const HEALTH_TIMEOUT_MS = 10_000;
const KEEP_WARM_TIMEOUT_MS = 10_000;
// Transcribing two minutes of audio, the service's limit, takes a few seconds; a service that
// takes longer is stuck.
const TRANSCRIPTION_TIMEOUT_MS = 30_000;
// What a service without the warm route answers, such as another OpenAI-compatible one.
const NO_WARM_ROUTE_STATUSES: ReadonlySet<number> = new Set([404, 405]);
// The metrics of the Server-Timing header in which the service tells of what it ran (see the
// transcription service in the README). `silent-inference` tells of the last silent inference that
// it ran: `dur`, how many milliseconds it lasted, `started-at`, when it began, in milliseconds
// since the epoch, and `desc="failed"` when it failed. `transcription` tells of the request itself.
// Each of the two may also tell how many pages of memory came back while it ran, in parameters that
// hold whole numbers, and leaves out a figure that the system gave the service none of.
const SILENT_INFERENCE_METRIC = 'silent-inference';
const TRANSCRIPTION_METRIC = 'transcription';
const FAILED_DESCRIPTION = 'failed';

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
      const metrics = readServerTiming(answer.headers);
      return {
        ok: true,
        text: answer.body.text,
        silentInference: findSilentInferenceWait(metrics, sentAtMs),
        memoryBroughtBack: findMemoryBroughtBack(findParameters(metrics, TRANSCRIPTION_METRIC)),
      };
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
 * Works out how long the request waited for the silent inference that the service tells of, and
 * whether it failed, or null when the service tells of none, as an older service or another one
 * does not.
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
function findSilentInferenceWait(
  metrics: readonly ServerTimingMetric[],
  sentAtMs: number,
): SilentInferenceWait | null {
  const parameters = findParameters(metrics, SILENT_INFERENCE_METRIC);
  if (parameters === null) {
    return null;
  }
  const lastedMs = readDecimal(parameters.get('dur'));
  const startedAtMs = readDecimal(parameters.get('started-at'));
  if (lastedMs === null || startedAtMs === null) {
    return null;
  }
  const waitedMs = computeDurationMs(sentAtMs, startedAtMs + lastedMs);
  return {
    waitedMs: Math.min(Math.round(lastedMs), Math.max(0, waitedMs)),
    lastedMs: Math.round(lastedMs),
    failed: parameters.get('desc') === FAILED_DESCRIPTION,
    memoryBroughtBack: findMemoryBroughtBack(parameters),
  };
}

/**
 * Reads the figures of memory that a metric gives, each null when it gives none or it is not a
 * count, and null for all of them when the metric gives no figure at all, as a service that does
 * not count memory sends none.
 */
function findMemoryBroughtBack(
  parameters: ReadonlyMap<string, string> | null,
): MemoryBroughtBack | null {
  if (parameters === null) {
    return null;
  }
  const memory: MemoryBroughtBack = {
    processPageIns: readWholeNumber(parameters.get('process-page-ins')),
    processMinorFaults: readWholeNumber(parameters.get('process-minor-faults')),
    hostSwapIns: readWholeNumber(parameters.get('host-swap-ins')),
    hostDecompressions: readWholeNumber(parameters.get('host-decompressions')),
  };
  return Object.values(memory).some((figure) => figure !== null) ? memory : null;
}

/** The parameters of the first metric of that name, or null when the service sent none. */
function findParameters(
  metrics: readonly ServerTimingMetric[],
  name: string,
): ReadonlyMap<string, string> | null {
  return metrics.find((metric) => metric.name === name)?.parameters ?? null;
}
