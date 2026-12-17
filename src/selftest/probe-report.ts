import type { LoggedService, ProbeLog, ProbeResult, ProbeRound } from './probe-log.ts';

/** A stretch of rounds in which a service was down. */
export interface Outage {
  readonly service: LoggedService;
  /** When its first failed probe began, and its last, in milliseconds since the epoch. */
  readonly from: number;
  readonly to: number;
  /** How many probes failed. */
  readonly probes: number;
  /** Why they failed, each reason once, in the order that they came. */
  readonly reasons: readonly string[];
  /** When the first probe that was answered again began, or null if it was still down at the end. */
  readonly backAt: number | null;
}

/** What the Mac's load was over the rounds. */
export interface LoadSummary {
  readonly samples: number;
  readonly peak: number;
  /** When the peak was sampled, in milliseconds since the epoch. */
  readonly peakAt: number;
  readonly mean: number;
}

/** What a report line starts with, as the self-test's own lines do: the time, and a space. */
const STAMP_WIDTH = 'HH:MM:SS '.length;

/** The lowest status of an error of the service's own, which the tests would meet as a failure. */
const SERVER_ERROR_STATUS = 500;

/**
 * Whether the service is down for the tests: it gave no answer, or answered with an error of its
 * own. Any other status says that it is there, as 401 does for a request with no credentials.
 */
export function isDown(probe: ProbeResult): boolean {
  return probe.status === null || probe.status >= SERVER_ERROR_STATUS;
}

/** The outages of the log, the first to begin first, and those that began together in log order. */
export function findOutages(log: ProbeLog): Outage[] {
  return log.services
    .flatMap((service) => findOutagesOfService(service, log))
    .toSorted((one, other) => one.from - other.from);
}

/** The part of an outage that is known before its end is. */
type OpenOutage = Omit<Outage, 'service' | 'backAt'>;

function findOutagesOfService(service: LoggedService, log: ProbeLog): Outage[] {
  const outages: Outage[] = [];
  let open: OpenOutage | null = null;
  for (const round of log.rounds) {
    const probe = findProbe(round, service.id);
    if (probe === null) {
      continue;
    }
    if (isDown(probe)) {
      open = extendOutage(open, round.at, describeFailure(probe, log.timeoutMs));
    } else if (open !== null) {
      outages.push({ service, ...open, backAt: round.at });
      open = null;
    }
  }
  if (open !== null) {
    outages.push({ service, ...open, backAt: null });
  }
  return outages;
}

/** What a service gave in a round, or null when the round did not ask it. */
function findProbe(round: ProbeRound, id: string): ProbeResult | null {
  return round.probes.find((probe) => probe.id === id) ?? null;
}

function extendOutage(open: OpenOutage | null, at: number, reason: string): OpenOutage {
  if (open === null) {
    return { from: at, to: at, probes: 1, reasons: [reason] };
  }
  return {
    from: open.from,
    to: at,
    probes: open.probes + 1,
    reasons: open.reasons.includes(reason) ? open.reasons : [...open.reasons, reason],
  };
}

/** Why a probe of a service that is down failed, as the report says it. */
function describeFailure(probe: ProbeResult, timeoutMs: number): string {
  if (probe.status !== null) {
    return `HTTP ${String(probe.status)}`;
  }
  return probe.error === 'timeout' || probe.error === null
    ? `no answer in ${String(timeoutMs / 1000)} s`
    : probe.error;
}

/** The peak and the mean of the load over the rounds, or null when there is no round. */
export function summarizeLoad(rounds: readonly ProbeRound[]): LoadSummary | null {
  let peak: ProbeRound | null = null;
  let total = 0;
  for (const round of rounds) {
    total += round.load;
    if (peak === null || round.load > peak.load) {
      peak = round;
    }
  }
  return peak === null
    ? null
    : { samples: rounds.length, peak: peak.load, peakAt: peak.at, mean: total / rounds.length };
}

/** The time of day, as the self-test's own lines give it: 13:05:09. */
export function formatClock(time: number): string {
  const date = new Date(time);
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
}

/**
 * The lines that the self-test prints at its end: how many rounds there were, what each service
 * answered in each of them, then each outage, the first to begin first, and the Mac's load. They
 * name the services and never their hosts, so that a report can be pasted as it is. The lines that
 * say something start with the time of the report, as those of the self-test do. A log that is
 * null is none that was made.
 */
export function formatProbeReport(log: ProbeLog | null, reportedAt: number): string[] {
  const stamp = formatClock(reportedAt);
  const say = (text: string): string => `${stamp} ${text}`;
  if (log === null) {
    return [say('PROBES none was made: there is no log of them')];
  }
  const notes = log.notes.map((note) => say(`PROBES ${note}`));
  const [first] = log.rounds;
  const last = log.rounds.at(-1);
  if (log.services.length === 0) {
    return [say('PROBES no service was probed'), ...notes];
  }
  if (first === undefined || last === undefined) {
    return [say('PROBES no round was completed'), ...notes];
  }
  const rounds = count(log.rounds.length, 'round');
  const services = count(log.services.length, 'service');
  const period = `from ${formatClock(first.at)} to ${formatClock(last.at)}`;
  const outages = findOutages(log);
  const load = summarizeLoad(log.rounds);
  return [
    say(`PROBES ${rounds} of ${services}, ${period}, one every ${String(log.intervalMs / 1000)} s`),
    ...notes,
    ...formatTable(log),
    ...(outages.length === 0
      ? [say('PROBES no outage: each service answered in every round')]
      : outages.map((outage) => say(formatOutage(outage)))),
    ...(load === null ? [] : [say(formatLoad(load))]),
  ];
}

function formatOutage(outage: Outage): string {
  const { service, from, to } = outage;
  const probes = count(outage.probes, 'probe');
  const when =
    from === to ? `at ${formatClock(from)}` : `from ${formatClock(from)} to ${formatClock(to)}`;
  const end =
    outage.backAt === null
      ? 'still down at the last round'
      : `back at ${formatClock(outage.backAt)}`;
  return `OUTAGE ${service.label}: ${probes} failed ${when} (${outage.reasons.join(', ')}), ${end}`;
}

function formatLoad(load: LoadSummary): string {
  const peak = `peak ${load.peak.toFixed(2)} at ${formatClock(load.peakAt)}`;
  const mean = `mean ${load.mean.toFixed(2)} over ${count(load.samples, 'sample')}`;
  return `LOAD of the Mac, as its 1-minute average: ${peak}, ${mean}`;
}

/** The column of the load, a number, which lines up on its last digit. */
const LOAD_COLUMN = 1;

/** The rounds, one line each: the time, the load, and what each service gave, under its id. */
function formatTable(log: ProbeLog): string[] {
  const header = ['time', 'load', ...log.services.map((service) => service.id)];
  const rows = log.rounds.map((round) => [
    formatClock(round.at),
    round.load.toFixed(2),
    ...log.services.map((service) => describeCell(findProbe(round, service.id))),
  ]);
  const widths = header.map((cell, column) =>
    Math.max(cell.length, ...rows.map((row) => row[column]?.length ?? 0)),
  );
  return [header, ...rows].map((row) => {
    const cells = row.map((cell, column) =>
      column === LOAD_COLUMN
        ? cell.padStart(widths[column] ?? 0)
        : cell.padEnd(widths[column] ?? 0),
    );
    return `${' '.repeat(STAMP_WIDTH)}${cells.join('  ')}`.trimEnd();
  });
}

/** What a service gave in a round: its status, or why it gave none, or a dash if it was not asked. */
function describeCell(probe: ProbeResult | null): string {
  if (probe === null) {
    return '-';
  }
  return probe.status === null ? (probe.error ?? 'error') : String(probe.status);
}

function count(amount: number, noun: string): string {
  return `${String(amount)} ${noun}${amount === 1 ? '' : 's'}`;
}
