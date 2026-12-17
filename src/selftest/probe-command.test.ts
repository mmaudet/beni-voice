import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeFakeHttpServers,
  type FakeHttpServer,
  startFakeHttpServer,
} from '../adapters/fake-http-server.ts';
import { isRecord } from '../json.ts';
import { USER_AGENT } from '../servers/met-norway.ts';
import { MET_NORWAY_URL_ENV } from '../servers/weather-settings.ts';
import { STAAN_URL_ENV } from '../servers/web-settings.ts';
import { formatLogRound, formatLogStart, parseProbeLog } from './probe-log.ts';

const COMMAND = fileURLToPath(new URL('./probe-command.ts', import.meta.url));

/** How long a test waits for the probes to do what it expects of them. */
const WAIT_MS = 15_000;

let folder = '';
/** The processes that a test started, which no test is to leave running. */
const processes: ChildProcess[] = [];
/** The ids of processes that a test started without being their parent. */
const orphans: number[] = [];

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'probes-test-'));
});

afterEach(async () => {
  for (const child of processes.splice(0)) {
    child.kill('SIGKILL');
  }
  for (const pid of orphans.splice(0)) {
    if (isRunning(pid)) {
      process.kill(pid, 'SIGKILL');
    }
  }
  await closeFakeHttpServers();
  await rm(folder, { recursive: true, force: true });
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Runs the command as the self-test does, with Node. */
function runCommand(...args: string[]): Promise<{ stdout: string; stderr: string }> {
  return promisify(execFile)(process.execPath, [COMMAND, ...args]);
}

/** Runs the command, which must fail, and gives its exit code and what it said on stderr. */
async function runFailingCommand(...args: string[]): Promise<{ code: unknown; stderr: unknown }> {
  try {
    await runCommand(...args);
  } catch (error: unknown) {
    if (isRecord(error)) {
      return { code: error.code, stderr: error.stderr };
    }
  }
  throw new Error('the command was to fail');
}

describe('the report of the probes, as a command', () => {
  it('prints what a log file holds, and succeeds', async () => {
    const file = join(folder, 'probes.jsonl');
    const service = { id: 'llm', label: "the language model's gateway" };
    const start = {
      startedAt: 0,
      intervalMs: 5_000,
      timeoutMs: 5_000,
      services: [service],
      notes: [],
    };
    await writeFile(
      file,
      formatLogStart(start) +
        formatLogRound({ at: 5_000, load: 2, probes: [{ id: 'llm', status: 401, error: null }] }) +
        formatLogRound({
          at: 10_000,
          load: 3,
          probes: [{ id: 'llm', status: null, error: 'timeout' }],
        }),
    );

    const { stdout } = await runCommand('report', file);

    const lines = stdout.trimEnd().split('\n');
    expect(lines[0]).toMatch(
      /^\d\d:\d\d:\d\d PROBES 2 rounds of 1 service, from \S+ to \S+, one every 5 s$/,
    );
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^\d\d:\d\d:\d\d OUTAGE the language model's gateway: 1 probe failed at \S+ \(no answer in 5 s\), still down at the last round$/,
      ),
    );
    expect(lines.at(-1)).toMatch(
      /^\d\d:\d\d:\d\d LOAD of the Mac, .* peak 3\.00 at \S+, mean 2\.50 over 2 samples$/,
    );
  });

  it('says that no probe was made, and succeeds, when there is no log file', async () => {
    const { stdout } = await runCommand('report', join(folder, 'missing.jsonl'));

    expect(stdout).toMatch(/^\d\d:\d\d:\d\d PROBES none was made: there is no log of them\n$/);
  });

  it('says that no probe was made, and succeeds, when the log file is not a log', async () => {
    const file = join(folder, 'not-a-log.jsonl');
    await writeFile(file, 'this is not a log\n');

    const { stdout } = await runCommand('report', file);

    expect(stdout).toMatch(/PROBES none was made/);
  });
});

describe('the probes, as a command', () => {
  it.each([
    [[]],
    [['run']],
    [['report']],
    [['stop', 'probes.jsonl']],
    [['report', 'probes.jsonl', 'more']],
    [['run', 'probes.jsonl', '--interval-ms']],
    [['run', 'probes.jsonl', '--interval-ms', 'soon']],
    [['run', 'probes.jsonl', '--interval-ms', '0']],
    [['run', 'probes.jsonl', '--every', '5000']],
  ])('says how to use it, and fails, when it is given what is not a command: %j', async (args) => {
    const failure = await runFailingCommand(...args);

    expect(failure.code).toBe(2);
    expect(failure.stderr).toMatch(/^Usage: node src\/selftest\/probe-command\.ts run /);
  });
});

/** What stands in for the services that the tests call: a fake server for each. */
type FakeServices = Readonly<
  Record<'gateway' | 'calendar' | 'mail' | 'chat' | 'weather' | 'web' | 'gradium', FakeHttpServer>
>;

async function startFakeServices(): Promise<FakeServices> {
  const answer = { status: 401, body: {} };
  return {
    gateway: await startFakeHttpServer(answer),
    calendar: await startFakeHttpServer(answer),
    mail: await startFakeHttpServer(answer),
    chat: await startFakeHttpServer(answer),
    weather: await startFakeHttpServer(answer),
    web: await startFakeHttpServer(answer),
    gradium: await startFakeHttpServer(answer),
  };
}

/** Puts a launcher with this script first on a PATH, and gives the folder that holds it. */
async function installLauncher(script: string): Promise<string> {
  const bin = join(folder, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'mcp-twake-ai'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return bin;
}

/**
 * A launcher that prints the environment of each Twake server, as `status --print-env` does, with
 * what the probes do not keep: the account's name and the command that gets its token.
 */
function installTwakeLauncher(services: FakeServices): Promise<string> {
  return installLauncher(
    [
      'case "$3" in',
      `dav) printf '%s\\n' 'DAV_URL=${services.calendar.url}/dav/' 'DAV_ORGANIZER_EMAIL=presenter@twake.example' ;;`,
      `mail) printf '%s\\n' 'JMAP_SESSION_URL=${services.mail.url}/jmap/session' "JMAP_TOKEN_COMMAND='node' 'token'" ;;`,
      `chat) printf '%s\\n' 'MATRIX_USER_ID=@presenter:twake.example' 'MATRIX_HOMESERVER_URL=${services.chat.url}/' 'TOM_URL=https://tom.twake.example/' ;;`,
      'esac',
    ].join('\n'),
  );
}

/** The environment that points the command at the fake services, and at nothing of the Mac's. */
function makeEnv(bin: string, services: FakeServices): Record<string, string> {
  return {
    PATH: `${bin}:/usr/bin:/bin`,
    BENI_LLM_BASE_URL: `${services.gateway.url}/v1`,
    BENI_GRADIUM_URL: `${services.gradium.url}/api`,
    [MET_NORWAY_URL_ENV]: services.weather.url,
    [STAAN_URL_ENV]: `${services.web.url}/v2`,
  };
}

interface RunningProbes {
  readonly child: ChildProcess;
  /** What the probes said on stderr so far. */
  readonly stderr: () => string;
}

/** Starts the probes at a short interval, as the self-test starts them. */
function startProbes(file: string, env: Record<string, string>): RunningProbes {
  const child = spawn(process.execPath, [COMMAND, 'run', file, '--interval-ms', '100'], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  processes.push(child);
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return { child, stderr: () => stderr };
}

function readLog(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function countRounds(file: string): number {
  return parseProbeLog(readLog(file))?.rounds.length ?? 0;
}

/** Waits until this many more rounds are in the log. */
async function waitForRounds(file: string, more: number): Promise<void> {
  const target = countRounds(file) + more;
  await vi.waitFor(
    () => {
      expect(countRounds(file)).toBeGreaterThanOrEqual(target);
    },
    { timeout: WAIT_MS, interval: 25 },
  );
}

/** Stops the probes as the self-test does, and waits until they are gone. */
function stopProbes(running: RunningProbes): Promise<void> {
  return new Promise((resolve) => {
    if (running.child.exitCode !== null || running.child.signalCode !== null) {
      resolve();
      return;
    }
    running.child.once('exit', () => {
      resolve();
    });
    running.child.kill('SIGTERM');
  });
}

/** The distinct requests that a fake service got, as "GET /path". */
function listRoutes(service: FakeHttpServer): string[] {
  return [...new Set(service.requests.map((request) => request.route))];
}

/** The distinct User-Agents that a fake service got. */
function listUserAgents(service: FakeHttpServer): (string | undefined)[] {
  return [...new Set(service.headers.map((headers) => headers['user-agent']))];
}

describe('the probes, as they run', () => {
  it('probe each service that the tests call, and the report says what each gave and when one was down', async () => {
    const services = await startFakeServices();
    const bin = await installTwakeLauncher(services);
    const file = join(folder, 'probes.jsonl');
    const running = startProbes(file, makeEnv(bin, services));

    await waitForRounds(file, 2);
    services.gateway.changeAnswer({ status: 503, body: {} });
    await waitForRounds(file, 3);
    services.gateway.changeAnswer({ status: 401, body: {} });
    await waitForRounds(file, 2);
    await stopProbes(running);
    const { stdout } = await runCommand('report', file);

    const lines = stdout.trimEnd().split('\n');
    expect(lines[0]).toMatch(
      /^\d\d:\d\d:\d\d PROBES \d+ rounds of 7 services, from \S+ to \S+, one every 0\.1 s$/,
    );
    expect(lines[1]).toMatch(
      /^\s+time\s+load\s+llm\s+calendar\s+mail\s+chat\s+weather\s+web\s+gradium$/,
    );
    expect(lines.filter((line) => line.includes(' OUTAGE '))).toEqual([
      expect.stringMatching(
        /^\d\d:\d\d:\d\d OUTAGE the language model's gateway: \d+ probes failed from \S+ to \S+ \(HTTP 503\), back at \S+$/,
      ),
    ]);
    expect(lines.at(-1)).toMatch(
      /^\d\d:\d\d:\d\d LOAD of the Mac, as its 1-minute average: peak \d+\.\d\d at \S+, mean \d+\.\d\d over \d+ samples$/,
    );
    expect(running.stderr()).toBe('');
  }, 30_000);

  it('ask each service where it is asked for nothing that costs, send no key, and name the app to MET Norway alone', async () => {
    const services = await startFakeServices();
    const bin = await installTwakeLauncher(services);
    const file = join(folder, 'probes.jsonl');
    const running = startProbes(file, makeEnv(bin, services));

    await waitForRounds(file, 2);
    await stopProbes(running);

    expect(listRoutes(services.gateway)).toEqual(['GET /v1/models']);
    expect(listRoutes(services.calendar)).toEqual(['GET /dav/']);
    expect(listRoutes(services.mail)).toEqual(['GET /jmap/session']);
    expect(listRoutes(services.chat)).toEqual(['GET /_matrix/client/versions']);
    expect(listRoutes(services.weather)).toEqual(['GET /']);
    expect(listRoutes(services.web)).toEqual(['GET /']);
    expect(listRoutes(services.gradium)).toEqual(['GET /']);
    for (const service of Object.values(services)) {
      for (const headers of service.headers) {
        expect(Object.keys(headers).filter((name) => /auth|cookie|key|token/i.test(name))).toEqual(
          [],
        );
      }
    }
    expect(listUserAgents(services.weather)).toEqual([USER_AGENT]);
    const { weather, ...others } = services;
    expect(weather.headers.length).toBeGreaterThan(0);
    for (const service of Object.values(others)) {
      expect(service.headers.length).toBeGreaterThan(0);
      expect(listUserAgents(service).join(' ')).not.toMatch(/beni-voice|github\.com|mmaudet/);
    }
  }, 30_000);

  it('keep no host, no account name and nothing that the launcher printed, in the log or the report', async () => {
    const services = await startFakeServices();
    const bin = await installTwakeLauncher(services);
    const file = join(folder, 'probes.jsonl');
    const running = startProbes(file, makeEnv(bin, services));

    await waitForRounds(file, 2);
    await stopProbes(running);
    const { stdout } = await runCommand('report', file);

    const log = readLog(file);
    expect(log).toContain('Twake Calendar');
    expect(stdout).toMatch(/\bcalendar\b/);
    for (const text of [log, stdout]) {
      expect(text).not.toMatch(/presenter|TOKEN|127\.0\.0\.1|twake\.example|https?:/i);
    }
  }, 30_000);

  it('probe the other services, with a note in fixed words, when the config cannot be read', async () => {
    const services = await startFakeServices();
    const bin = await installTwakeLauncher(services);
    const file = join(folder, 'probes.jsonl');
    const running = startProbes(file, {
      ...makeEnv(bin, services),
      BENI_LLM_BASE_URL: 'not a url, but secret',
    });

    await waitForRounds(file, 2);
    await stopProbes(running);
    const { stdout } = await runCommand('report', file);

    expect(stdout).toContain(
      "PROBES the language model's gateway is not probed: the config could not be read.\n",
    );
    expect(stdout).toContain('PROBES Gradium is not probed: the config could not be read.\n');
    expect(stdout).toMatch(/^\s+time\s+load\s+calendar\s+mail\s+chat\s+weather\s+web$/m);
    expect(stdout).not.toMatch(/BENI_|config file|secret|https?:/);
    expect(services.gateway.requests).toEqual([]);
    expect(services.gradium.requests).toEqual([]);
    expect(services.weather.requests.length).toBeGreaterThan(0);
  }, 30_000);

  it('say which Twake services are not probed, and why, when the launcher fails, and probe the rest', async () => {
    const services = await startFakeServices();
    const bin = await installLauncher(
      `echo 'no session for https://tom.twake.example' >&2\nexit 2`,
    );
    const file = join(folder, 'probes.jsonl');
    const running = startProbes(file, makeEnv(bin, services));

    await waitForRounds(file, 2);
    await stopProbes(running);
    const { stdout } = await runCommand('report', file);

    expect(stdout).toContain(
      'PROBES Twake Calendar is not probed: the launcher gave no address (exit code 2).\n',
    );
    expect(stdout).toContain(
      'PROBES Twake Chat is not probed: the launcher gave no address (exit code 2).\n',
    );
    expect(stdout).toMatch(/^\s+time\s+load\s+llm\s+weather\s+web\s+gradium$/m);
    expect(stdout).not.toMatch(/tom\.twake|no session/);
  }, 30_000);

  it('stop by themselves when what started them is killed outright, even before they have found the services', async () => {
    const marker = join(folder, 'launcher-ran');
    const bin = await installLauncher(`touch '${marker}'\nsleep 1`);
    const file = join(folder, 'probes.jsonl');
    const starter = spawn(
      '/bin/sh',
      ['-c', '"$0" "$@" & echo $!; wait', process.execPath, COMMAND, 'run', file],
      { env: { PATH: `${bin}:/usr/bin:/bin` }, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    processes.push(starter);
    const pid = Number.parseInt(await readFirstLine(starter.stdout), 10);
    orphans.push(pid);

    await vi.waitFor(
      () => {
        expect(existsSync(marker)).toBe(true);
      },
      { timeout: WAIT_MS, interval: 25 },
    );
    starter.kill('SIGKILL');

    await vi.waitFor(
      () => {
        expect(isRunning(pid)).toBe(false);
      },
      { timeout: WAIT_MS, interval: 50 },
    );
  }, 30_000);
});

function readFirstLine(stream: Readable): Promise<string> {
  return new Promise((resolve) => {
    stream.once('data', (chunk: Buffer) => {
      resolve(chunk.toString().trim());
    });
  });
}
