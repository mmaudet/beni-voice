import { setTimeout as sleep } from 'node:timers/promises';

import { isPlayableWav } from '../audio/wav.ts';
import type { SpeechPiece } from '../conversation/ports.ts';
import { describeError, describeTimeout } from '../errors.ts';
import { isSuccess, readJson } from '../http.ts';

/** How long a voice's service may take, past which the voice gives up. */
export interface SpeechLimits {
  /** How long the service may take to send the first samples, before the next voice speaks. */
  readonly firstSamplesLimitMs: number;
  /** How long the service may then go without sending more of the audio. */
  readonly pieceGapLimitMs: number;
  /** How long the whole audio may take, or null for no limit. */
  readonly wholeLimitMs: number | null;
}

export interface SpeechPiecesOptions {
  /** Names the voice's service in what goes wrong, such as "Gradium". */
  readonly service: string;
  readonly limits: SpeechLimits;
  /**
   * The reason that the body of a refusal gives, or null when it gives none. The reason goes into
   * the message as it is, so it must hide any secret that the service may echo, such as its key.
   */
  readonly findRefusalReason: (body: unknown) => string | null;
  /** Aborting it cancels the request. */
  readonly signal: AbortSignal;
  /**
   * How long to wait before asking again a service that answers that it is busy, with HTTP 429, as
   * a server that says one text at a time does, until the limit of the first samples; or null to
   * take that answer as a refusal.
   */
  readonly busyRetryMs: number | null;
}

/** The status of a service that refuses a request for now, such as a busy one. */
const TOO_MANY_REQUESTS = 429;

type LimitName = 'first samples' | 'piece gap' | 'whole';

interface LimitReached {
  readonly limit: LimitName;
  readonly ms: number;
}

/**
 * Asks a voice's service for WAV audio and passes the audio on as it arrives: the first piece holds
 * the header and the first samples. A failure, such as a refusal or a limit reached, ends the
 * pieces with why the audio stopped. A service that answers that it is busy is asked again, when
 * the options give a wait for that.
 */
export async function* fetchSpeechPieces(
  url: URL,
  request: Pick<RequestInit, 'method' | 'headers' | 'body'>,
  options: SpeechPiecesOptions,
): AsyncGenerator<SpeechPiece> {
  const { service, limits } = options;
  const cancellation = new AbortController();
  const reached: { current: LimitReached | null } = { current: null };
  const armLimit = (limit: LimitName, ms: number): NodeJS.Timeout =>
    setTimeout(() => {
      reached.current = { limit, ms };
      cancellation.abort();
    }, ms);
  let pieceTimer = armLimit('first samples', limits.firstSamplesLimitMs);
  const wholeTimer = limits.wholeLimitMs === null ? null : armLimit('whole', limits.wholeLimitMs);
  /** Gives the service the gap limit again for its next piece; rearming a timer cannot fail. */
  const allowNextPiece = (): void => {
    clearTimeout(pieceTimer);
    pieceTimer = armLimit('piece gap', limits.pieceGapLimitMs);
  };
  let started = false;
  /** Why the service is busy, while beni-voice waits to ask it again, or null. */
  let busy: string | null = null;
  try {
    const init = { ...request, signal: AbortSignal.any([options.signal, cancellation.signal]) };
    let response = await fetch(url, init);
    while (response.status === TOO_MANY_REQUESTS && options.busyRetryMs !== null) {
      busy = describeStatus(response.status, options.findRefusalReason(await readJson(response)));
      await sleep(options.busyRetryMs, undefined, { signal: init.signal });
      response = await fetch(url, init);
    }
    busy = null;
    if (!isSuccess(response.status)) {
      const reason = options.findRefusalReason(await readJson(response));
      yield { ok: false, error: describeRefusal(service, response.status, reason) };
      return;
    }
    if (response.body === null) {
      yield { ok: false, error: describeMissingAudio(service) };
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
      yield { ok: false, error: describeMissingAudio(service) };
    }
  } catch (error: unknown) {
    yield { ok: false, error: describeFailure(service, error, reached.current, started, busy) };
  } finally {
    clearTimeout(pieceTimer);
    if (wholeTimer !== null) {
      clearTimeout(wholeTimer);
    }
    // Ends the request when the reader stops before the end of the audio.
    cancellation.abort();
  }
}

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

function describeMissingAudio(service: string): string {
  return `${service} answered without WAV audio`;
}

/** Why the service refused, with the reason that its answer gives if any, and the status. */
function describeRefusal(service: string, status: number, reason: string | null): string {
  return `${service} refused the request: ${describeStatus(status, reason)}`;
}

/** The status of a refusal, after the reason that its answer gives if any. */
function describeStatus(status: number, reason: string | null): string {
  const code = `HTTP ${String(status)}`;
  return reason === null ? code : `${reason} (${code})`;
}

/**
 * Why the audio stopped: the limit the service went past, or the error, before or after the audio
 * began. A limit reached while the service was busy gives why it was.
 */
function describeFailure(
  service: string,
  error: unknown,
  reached: LimitReached | null,
  started: boolean,
  busy: string | null,
): string {
  if (reached === null) {
    return started
      ? `${service} stopped sending audio: ${describeError(error)}`
      : `${service} did not answer: ${describeError(error)}`;
  }
  const seconds = String(reached.ms / 1000);
  if (busy !== null) {
    return `${service} was still busy after ${seconds} s: ${busy}`;
  }
  switch (reached.limit) {
    case 'first samples':
      return `${service} sent no audio within ${seconds} s`;
    case 'piece gap':
      return `${service} sent nothing for ${seconds} s`;
    case 'whole':
      return `${service} ${describeTimeout(reached.ms)}`;
  }
}
