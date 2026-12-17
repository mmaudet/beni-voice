import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { fileURLToPath } from 'node:url';

import { fetchConfig } from '../config.ts';
import { describeError } from '../errors.ts';
import { MET_NORWAY_URL } from '../servers/met-norway.ts';
import { STAAN_URL } from '../servers/staan.ts';
import { MET_NORWAY_URL_ENV } from '../servers/weather-settings.ts';
import { STAAN_URL_ENV } from '../servers/web-settings.ts';
import { runLauncher } from './probe-launcher.ts';
import { formatLogRound, formatLogStart, parseProbeLog, type ProbeLogStart } from './probe-log.ts';
import { formatProbeReport } from './probe-report.ts';
import { runProbes } from './probe-requests.ts';
import { fetchProbeTargets, type ProbeTarget, type ProbeTargets } from './probe-targets.ts';

const USAGE =
  'Usage: node src/selftest/probe-command.ts run <log file> [--interval-ms <ms>]\n' +
  '       node src/selftest/probe-command.ts report <log file>';

const USAGE_EXIT_CODE = 2;

const CONFIG_PATH = fileURLToPath(new URL('../../beni-voice.config.json', import.meta.url));

/** The time between the starts of two rounds of probes. */
const DEFAULT_INTERVAL_MS = 5_000;

/** How long a probe waits for its service to answer. */
const PROBE_TIMEOUT_MS = 5_000;

/** The launcher answers `status --print-env` in under a second, unless the Mac is loaded. */
const LAUNCHER_TIMEOUT_MS = 15_000;

/**
 * The process that started the probes, read as the command starts, before anything waits. The
 * self-test stops the probes as it ends, but one that is killed outright runs no cleanup and leaves
 * them to the init process, which `process.ppid` gives from then on in place of the starter: only
 * the starter read here can tell that it is gone.
 */
const STARTER_PID = process.ppid;

/**
 * The probes of the self-test, which runs `run` beside the end-to-end tests and `report` once they
 * are over. `run` probes the services that the tests call every few seconds, with the Mac's load,
 * and adds a line to the log file for each round, until it is stopped or its starter is gone.
 * `report` prints what the log file holds, and never fails: the self-test's result is that of its
 * tests alone.
 */
async function main(args: readonly string[]): Promise<number> {
  const [command, file, ...options] = args;
  if (file !== undefined && command === 'run') {
    return runCommand(file, options);
  }
  if (file !== undefined && command === 'report' && options.length === 0) {
    return reportCommand(file);
  }
  return failWithUsage();
}

function failWithUsage(): number {
  process.stderr.write(`${USAGE}\n`);
  return USAGE_EXIT_CODE;
}

async function runCommand(file: string, options: readonly string[]): Promise<number> {
  const intervalMs = readIntervalMs(options);
  if (intervalMs === null) {
    return failWithUsage();
  }
  try {
    const found = await fetchTargets();
    writeFileSync(file, formatLogStart(makeStart(found, intervalMs)));
    await probeUntilStarterIsGone(found.targets, file, intervalMs);
    return 0;
  } catch (error: unknown) {
    process.stderr.write(`The probes stopped: ${describeError(error)}\n`);
    return 1;
  }
}

function readIntervalMs(options: readonly string[]): number | null {
  if (options.length === 0) {
    return DEFAULT_INTERVAL_MS;
  }
  const [flag, value, ...others] = options;
  const interval = Number(value);
  return flag === '--interval-ms' &&
    others.length === 0 &&
    Number.isInteger(interval) &&
    interval > 0
    ? interval
    : null;
}

/**
 * The services that the tests call, at the addresses that the tests use: those of the config, as
 * beni-voice reads it, those of the servers of its own, and those of the Twake launcher. A config
 * that cannot be read leaves out the two services that it gives the address of, with a note in
 * fixed words and none of its errors, which name its file: the others are probed all the same.
 */
async function fetchTargets(): Promise<ProbeTargets> {
  const loaded = await fetchConfig(CONFIG_PATH, process.env);
  return fetchProbeTargets(
    {
      llmBaseUrl: loaded.ok ? loaded.config.llm.baseUrl : null,
      gradiumUrl: loaded.ok ? loaded.config.voices.gradiumUrl : null,
      weatherUrl: process.env[MET_NORWAY_URL_ENV] ?? MET_NORWAY_URL,
      webUrl: process.env[STAAN_URL_ENV] ?? STAAN_URL,
    },
    (command, args) => runLauncher(command, args, LAUNCHER_TIMEOUT_MS),
  );
}

function makeStart(found: ProbeTargets, intervalMs: number): ProbeLogStart {
  return {
    startedAt: Date.now(),
    intervalMs,
    timeoutMs: PROBE_TIMEOUT_MS,
    services: found.targets.map(({ id, label }) => ({ id, label })),
    notes: found.notes,
  };
}

/** Whether the process that started the probes is gone, and nobody reads them any more. */
function isStarterGone(): boolean {
  return process.ppid !== STARTER_PID;
}

/**
 * Probes the targets every interval, adding each round to the log file, until the process that
 * started the probes is gone. It has no result to give: each round is in the file as it ends. A
 * round that cannot be written throws, and runCommand reports it, as a log that stopped growing
 * would read as services that stayed up.
 */
async function probeUntilStarterIsGone(
  targets: readonly ProbeTarget[],
  file: string,
  intervalMs: number,
): Promise<void> {
  if (targets.length === 0 || isStarterGone()) {
    return;
  }
  const stop = new AbortController();
  await runProbes(targets, {
    intervalMs,
    timeoutMs: PROBE_TIMEOUT_MS,
    now: () => Date.now(),
    readLoad: () => loadavg()[0] ?? 0,
    signal: stop.signal,
    onRound: (round) => {
      appendFileSync(file, formatLogRound(round));
      if (isStarterGone()) {
        stop.abort();
      }
    },
  });
}

function reportCommand(file: string): number {
  const log = parseProbeLog(readLogText(file));
  process.stdout.write(`${formatProbeReport(log, Date.now()).join('\n')}\n`);
  return 0;
}

function readLogText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

process.exitCode = await main(process.argv.slice(2));
