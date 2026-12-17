import { describeError } from './errors.ts';

/** A service's answer, whatever its HTTP status, or why there was none. */
export type ServiceAnswer =
  | {
      readonly ok: true;
      readonly status: number;
      /** The headers of the response, which a service may use to say how long its answer holds. */
      readonly headers: Headers;
      readonly body: unknown;
    }
  | { readonly ok: false; readonly error: string };

export interface ServiceAnswerOptions {
  /** Aborting it cancels the request. */
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  /** Names the service when it does not answer, such as "the transcription service at <url>". */
  readonly service: string;
}

/** Sends a request and reads the JSON answer, unless the signal aborts or time runs out. */
export async function fetchServiceAnswer(
  url: URL,
  request: Pick<RequestInit, 'method' | 'headers' | 'body'>,
  options: ServiceAnswerOptions,
): Promise<ServiceAnswer> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...request,
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]),
    });
  } catch (error: unknown) {
    return { ok: false, error: `${options.service} did not answer: ${describeError(error)}` };
  }
  return {
    ok: true,
    status: response.status,
    headers: response.headers,
    body: await readJson(response),
  };
}

/** Resolves a path against a service's base URL, with or without its trailing slash. */
export function makeServiceUrl(base: string, path: string): URL {
  return new URL(path, base.endsWith('/') ? base : `${base}/`);
}

export function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/** The response's JSON body, or null when it has none or it is not JSON. */
export async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}
