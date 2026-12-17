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

/** What a service answered, whatever its HTTP status. */
export interface ServiceReply {
  readonly status: number;
  readonly headers: Headers;
  /** The JSON body, or null when it has none or it is not JSON. */
  readonly body: unknown;
}

/**
 * Sends a request to a service, which a failure calls by this name, and reads its answer whatever
 * its status, for a call that reads its headers or tells some statuses apart.
 */
export async function fetchServiceReply(
  url: URL,
  request: Pick<RequestInit, 'method' | 'headers'>,
  service: string,
  limits: CallLimits,
): Promise<Reading<ServiceReply>> {
  const answer = await fetchServiceAnswer(url, request, {
    signal: limits.signal,
    timeoutMs: Math.max(0, Math.ceil(limits.endsAt - performance.now())),
    service,
  });
  if (!answer.ok) {
    return answer;
  }
  const { status, headers, body } = answer;
  return { ok: true, value: { status, headers, body } };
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
  const reply = await fetchServiceReply(url, request, service, limits);
  if (!reply.ok) {
    return reply;
  }
  if (!isSuccess(reply.value.status)) {
    return { ok: false, error: `${service} answered HTTP ${String(reply.value.status)}.` };
  }
  return reply.value.body === null
    ? { ok: false, error: `${service} did not answer with JSON.` }
    : { ok: true, value: reply.value.body };
}
