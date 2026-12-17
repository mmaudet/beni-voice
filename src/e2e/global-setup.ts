import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { once } from 'node:events';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TestProject } from 'vitest/node';

import { fetchSayVoices, findFreePort, ROOT } from './support.ts';
import { fetchWarmUpPhrase, findTranscriptionProblem } from './warm-up.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The transcription service that the end-to-end tests use. */
    readonly transcriptionUrl: string;
  }
}

type ServiceProcess = ChildProcessByStdio<null, Readable, Readable>;

/** The model loads from the local cache in seconds, but uv may first have to sync the venv. */
const READY_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 10_000;
/** How much of the end of the service's log a startup failure shows. */
const KEPT_LOG_CHARS = 4_000;

/**
 * Starts a transcription service from the checkout, on a free port, so that the end-to-end tests
 * measure the code under test rather than a service started before the last change. Before it
 * hands the service's URL out, the service transcribes a phrase that say speaks, as a first
 * transcription once came back empty, during #92, and passed on a rerun. A transcription that
 * fails or comes back empty is made once more, which a line on stderr tells when the second one
 * answers; the setup fails, with the service's log, when the second one fails or comes back empty
 * too. A service that BENI_TRANSCRIPTION_URL names, such as the self-test's, is used as it is.
 * Returns the teardown that stops the service it started, or null when it started none.
 */
export async function setup(project: TestProject): Promise<(() => Promise<void>) | null> {
  const given = process.env.BENI_TRANSCRIPTION_URL;
  if (given !== undefined && given !== '') {
    project.provide('transcriptionUrl', given);
    return null;
  }
  // Made first, so that nothing is left to stop when say cannot make it.
  const phrase = await fetchWarmUpPhrase(await fetchSayVoices());
  const port = String(await findFreePort());
  const url = `http://127.0.0.1:${port}`;
  const service = spawn(
    'uv',
    [
      'run',
      '--locked',
      '--project',
      'transcription',
      'beni-transcription',
      'serve',
      '--port',
      port,
    ],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const watch = makeServiceWatch(service);
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!(await isServiceUp(url))) {
    const problem =
      watch.stopped ??
      (Date.now() > deadline ? `was not ready in ${String(READY_TIMEOUT_MS / 1000)} s` : null);
    if (problem !== null) {
      return failSetup(service, watch, problem);
    }
    await sleep(250);
  }
  const warmUpProblem = await findTranscriptionProblem(url, phrase);
  if (warmUpProblem !== null) {
    return failSetup(service, watch, warmUpProblem);
  }
  project.provide('transcriptionUrl', url);
  return () => stopService(service);
}

/** What a started service has done so far: the end of its log, and why it stopped if it did. */
interface ServiceWatch {
  readonly log: string;
  readonly stopped: string | null;
}

function makeServiceWatch(service: ServiceProcess): ServiceWatch {
  let log = '';
  let stopped: string | null = null;
  const keepLog = (chunk: Buffer): void => {
    log = (log + chunk.toString()).slice(-KEPT_LOG_CHARS);
  };
  service.stdout.on('data', keepLog);
  service.stderr.on('data', keepLog);
  service.on('error', (error) => {
    stopped = `could not start: ${error.message}`;
  });
  service.on('exit', (code, signal) => {
    stopped = `exited with ${code === null ? String(signal) : `code ${String(code)}`}`;
  });
  return {
    get log() {
      return log;
    },
    get stopped() {
      return stopped;
    },
  };
}

async function isServiceUp(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1_000) });
    return response.ok;
  } catch {
    return false;
  }
}

/** Stops the service that the tests cannot use, and fails the setup with why and its log. */
async function failSetup(
  service: ServiceProcess,
  watch: ServiceWatch,
  problem: string,
): Promise<never> {
  await stopService(service);
  throw new Error(`The tests' transcription service ${problem}. Its log:\n${watch.log}`);
}

/** Stops the service, killing it if it does not stop in time; stopping cannot fail. */
async function stopService(service: ServiceProcess): Promise<void> {
  if (service.exitCode !== null || service.signalCode !== null || service.pid === undefined) {
    return;
  }
  const exited = once(service, 'exit');
  service.kill('SIGTERM');
  const timedOut = sleep(STOP_TIMEOUT_MS, 'timed out', { ref: false });
  if ((await Promise.race([exited, timedOut])) === 'timed out') {
    service.kill('SIGKILL');
    await exited;
  }
}
