import { describeError } from './errors.ts';

const DECIMAL_NUMBER = /^\d+(?:\.\d+)?$/;
const WHOLE_NUMBER = /^\d+$/;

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

/** A metric of a Server-Timing header: its name, and its parameters by name, without quotes. */
export interface ServerTimingMetric {
  readonly name: string;
  readonly parameters: ReadonlyMap<string, string>;
}

/**
 * The metrics of the response's Server-Timing header, in the order given, or none when it has no
 * such header. A parameter that a metric gives twice has the value of its first.
 */
export function readServerTiming(headers: Headers): readonly ServerTimingMetric[] {
  const header = headers.get('server-timing');
  if (header === null) {
    return [];
  }
  return splitOutsideQuotes(header, ',').flatMap((metric) => {
    const [name = '', ...parameters] = splitOutsideQuotes(metric, ';').map((part) => part.trim());
    return name === '' ? [] : [{ name, parameters: readParameters(parameters) }];
  });
}

/** A number as Server-Timing writes a duration, whole or with decimals, or null if it is not one. */
export function readDecimal(text: string | undefined): number | null {
  return text !== undefined && DECIMAL_NUMBER.test(text) ? Number(text) : null;
}

/**
 * A count, such as pages of memory, as a service writes it in a parameter of its own: digits only,
 * and a number that JavaScript holds exactly. Null for anything else, so that a figure is never a
 * guess.
 */
export function readWholeNumber(text: string | undefined): number | null {
  if (text === undefined || !WHOLE_NUMBER.test(text)) {
    return null;
  }
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : null;
}

function readParameters(parameters: readonly string[]): ReadonlyMap<string, string> {
  const read = new Map<string, string>();
  for (const parameter of parameters) {
    const equals = parameter.indexOf('=');
    const name = parameter.slice(0, equals).trim();
    if (equals !== -1 && !read.has(name)) {
      read.set(name, unquote(parameter.slice(equals + 1).trim()));
    }
  }
  return read;
}

/** The text of a quoted string, with its escapes read, or a token as it is. */
function unquote(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1).replaceAll(/\\(.)/gu, '$1')
    : value;
}

/** Splits where the separator is outside a quoted string, in which a backslash escapes a character. */
function splitOutsideQuotes(text: string, separator: string): string[] {
  const parts: string[] = [];
  let part = '';
  let quoted = false;
  let escaped = false;
  for (const character of text) {
    if (character === separator && !quoted) {
      parts.push(part);
      part = '';
      continue;
    }
    part += character;
    if (escaped) {
      escaped = false;
    } else if (quoted && character === '\\') {
      escaped = true;
    } else if (character === '"') {
      quoted = !quoted;
    }
  }
  parts.push(part);
  return parts;
}
