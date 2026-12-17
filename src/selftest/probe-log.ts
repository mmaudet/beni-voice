import { isRecord } from '../json.ts';

/** What one probe of a service found. */
export interface ProbeResult {
  readonly id: string;
  /** The HTTP status that the service answered with, or null when it gave no answer. */
  readonly status: number | null;
  /** Why it gave none, as "timeout" or the code of the network error; null when it answered. */
  readonly error: string | null;
}

/** The probes made together, with the Mac's load as they began. */
export interface ProbeRound {
  /** When the round began, in milliseconds since the epoch. */
  readonly at: number;
  /** The Mac's load average over the last minute. */
  readonly load: number;
  readonly probes: readonly ProbeResult[];
}

/** A service that the log holds probes of, as the report names it: never by its host. */
export interface LoggedService {
  readonly id: string;
  readonly label: string;
}

/** What opens a log: when the probes started, how often, and which services they ask. */
export interface ProbeLogStart {
  readonly startedAt: number;
  readonly intervalMs: number;
  /** How long a probe waits for an answer. */
  readonly timeoutMs: number;
  readonly services: readonly LoggedService[];
  /** Why some services are not probed, one sentence for each. */
  readonly notes: readonly string[];
}

/** The probes of a run, which a file keeps one line at a time. */
export interface ProbeLog extends ProbeLogStart {
  readonly rounds: readonly ProbeRound[];
}

/** The line that opens a log, with its line break. */
export function formatLogStart(start: ProbeLogStart): string {
  return `${JSON.stringify({ kind: 'start', ...start })}\n`;
}

/** The line that a round adds to a log, with its line break. */
export function formatLogRound(round: ProbeRound): string {
  return `${JSON.stringify({ kind: 'round', ...round })}\n`;
}

type LogLine =
  | { readonly kind: 'start'; readonly start: ProbeLogStart }
  | { readonly kind: 'round'; readonly round: ProbeRound };

/**
 * The log that a file's text holds, or null when the text does not open with a start. A line that
 * is neither a start nor a round, such as the last of a log that was cut short, is left out.
 */
export function parseProbeLog(text: string): ProbeLog | null {
  let start: ProbeLogStart | null = null;
  const rounds: ProbeRound[] = [];
  for (const line of text.split('\n')) {
    const entry = parseLine(line);
    if (entry?.kind === 'round') {
      rounds.push(entry.round);
    } else if (entry !== null) {
      start ??= entry.start;
    }
  }
  return start === null ? null : { ...start, rounds };
}

function parseLine(line: string): LogLine | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(value)) {
    return null;
  }
  if (value.kind === 'start') {
    const start = readStart(value);
    return start === null ? null : { kind: 'start', start };
  }
  if (value.kind === 'round') {
    const round = readRound(value);
    return round === null ? null : { kind: 'round', round };
  }
  return null;
}

function readStart(value: Readonly<Record<string, unknown>>): ProbeLogStart | null {
  const { startedAt, intervalMs, timeoutMs } = value;
  if (
    typeof startedAt !== 'number' ||
    typeof intervalMs !== 'number' ||
    typeof timeoutMs !== 'number'
  ) {
    return null;
  }
  return {
    startedAt,
    intervalMs,
    timeoutMs,
    services: readList(value.services, readService),
    notes: readList(value.notes, readNote),
  };
}

function readService(item: unknown): LoggedService | null {
  if (!isRecord(item) || typeof item.id !== 'string' || typeof item.label !== 'string') {
    return null;
  }
  return { id: item.id, label: item.label };
}

function readNote(item: unknown): string | null {
  return typeof item === 'string' ? item : null;
}

function readRound(value: Readonly<Record<string, unknown>>): ProbeRound | null {
  const { at, load } = value;
  if (typeof at !== 'number' || typeof load !== 'number') {
    return null;
  }
  return { at, load, probes: readList(value.probes, readProbe) };
}

function readProbe(item: unknown): ProbeResult | null {
  if (!isRecord(item) || typeof item.id !== 'string') {
    return null;
  }
  const { status, error } = item;
  return {
    id: item.id,
    status: typeof status === 'number' ? status : null,
    error: typeof error === 'string' ? error : null,
  };
}

/** What a list of values holds that `readItem` can read, in order, or nothing when it is no list. */
function readList<T>(value: unknown, readItem: (item: unknown) => T | null): T[] {
  const items: readonly unknown[] = Array.isArray(value) ? value : [];
  return items.flatMap((item) => {
    const read = readItem(item);
    return read === null ? [] : [read];
  });
}
