import { setTimeout as sleep } from 'node:timers/promises';

import { isRecord } from '../json.ts';
import type { ProbeResult, ProbeRound } from './probe-log.ts';
import type { ProbeTarget } from './probe-targets.ts';

export interface ProbeOptions {
  /** How long a probe waits for an answer. */
  readonly timeoutMs: number;
  /** The time it is, in milliseconds since the epoch. */
  readonly now: () => number;
  /** The Mac's load average over the last minute. */
  readonly readLoad: () => number;
}

export interface ProbeLoopOptions extends ProbeOptions {
  /** The time between the starts of two rounds. */
  readonly intervalMs: number;
  /** Stops the loop. The round in progress is dropped, as its probes may have been cut short. */
  readonly signal: AbortSignal;
  readonly onRound: (round: ProbeRound) => void;
}

/**
 * Asks a service for its address, and nothing else: no key, no account name and nothing of the
 * presenter's. The one header that it sets is the target's User-Agent, if it has one, and a target
 * has one only where the app's own calls send it. What the service answers does not matter, as any
 * status says that it is there, so a redirect is not followed, and the body is not read: the probe
 * hangs up once it has the status, which frees the connection. A service that says nothing in time,
 * or whose connection fails, has no status, and the probe says why.
 */
export async function probeTarget(target: ProbeTarget, timeoutMs: number): Promise<ProbeResult> {
  const hangUp = new AbortController();
  try {
    const response = await fetch(target.url, {
      method: 'GET',
      redirect: 'manual',
      headers: target.userAgent === null ? {} : { 'User-Agent': target.userAgent },
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), hangUp.signal]),
    });
    return { id: target.id, status: response.status, error: null };
  } catch (error: unknown) {
    return { id: target.id, status: null, error: describeProbeFailure(error) };
  } finally {
    hangUp.abort();
  }
}

/**
 * Why a probe got no answer, in a word: "timeout" when it ran out of time, else the code of the
 * network error, such as ENOTFOUND for a name that no DNS gives or ECONNREFUSED.
 */
export function describeProbeFailure(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'error';
  }
  if (error.name === 'TimeoutError') {
    return 'timeout';
  }
  const cause: unknown = error.cause;
  return isRecord(cause) && typeof cause.code === 'string' ? cause.code : 'error';
}

/** Probes every service at once, so that one that does not answer holds none of the others up. */
export async function probeRound(
  targets: readonly ProbeTarget[],
  options: ProbeOptions,
): Promise<ProbeRound> {
  const at = options.now();
  const load = options.readLoad();
  const probes = await Promise.all(targets.map((target) => probeTarget(target, options.timeoutMs)));
  return { at, load, probes };
}

/**
 * Probes the services in rounds that start an interval apart, or one after the other when a round
 * lasts longer, and gives each round as it ends, until the signal aborts.
 */
export async function runProbes(
  targets: readonly ProbeTarget[],
  options: ProbeLoopOptions,
): Promise<void> {
  while (!hasStopped(options.signal)) {
    const startedAt = options.now();
    const round = await probeRound(targets, options);
    if (hasStopped(options.signal)) {
      return;
    }
    options.onRound(round);
    const waitMs = Math.max(0, startedAt + options.intervalMs - options.now());
    try {
      await sleep(waitMs, undefined, { signal: options.signal });
    } catch {
      return;
    }
  }
}

/** Whether the signal has aborted by now: what the flag says is not settled across an await. */
function hasStopped(signal: AbortSignal): boolean {
  return signal.aborted;
}
