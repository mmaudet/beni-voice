import { fetchServiceAnswer, isSuccess } from '../http.ts';

/** What reading from a service gave: a value, or why there is none, for the model to read. */
export type Reading<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

/** What one call of a tool holds all of its requests to. */
export interface CallLimits {
  /** Aborts when the client gives up on the call. */
  readonly signal: AbortSignal;
  /** When the call must be over, as performance.now() tells it. */
  readonly endsAt: number;
}

/** The limits of a call that starts now: it ends after this deadline, or when the signal aborts. */
export function makeCallLimits(signal: AbortSignal, deadlineMs: number): CallLimits {
  return { signal, endsAt: performance.now() + deadlineMs };
}

/**
 * Sends a request to a service, which a failure calls by this name, and reads its JSON answer. An
 * error status is told without what the service said with it, which may echo the key.
 */
export async function fetchServiceJson(
  url: URL,
  request: Pick<RequestInit, 'method' | 'headers'>,
  service: string,
  limits: CallLimits,
): Promise<Reading<unknown>> {
  const answer = await fetchServiceAnswer(url, request, {
    signal: limits.signal,
    timeoutMs: Math.max(0, Math.ceil(limits.endsAt - performance.now())),
    service,
  });
  if (!answer.ok) {
    return answer;
  }
  if (!isSuccess(answer.status)) {
    return { ok: false, error: `${service} answered HTTP ${String(answer.status)}.` };
  }
  return answer.body === null
    ? { ok: false, error: `${service} did not answer with JSON.` }
    : { ok: true, value: answer.body };
}
