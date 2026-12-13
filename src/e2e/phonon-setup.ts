import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

import { type ProcessResult, runProcess } from '../adapters/processes.ts';
import { isRecord } from '../json.ts';
import { findFreePort, ROOT } from './support.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The base URL of the Phonon server that the end-to-end tests use, ending in /v1. */
    readonly phononUrl: string;
  }
}

/** The script waits up to 120 s for a first start, which downloads the catalog of voices. */
const SCRIPT_TIMEOUT_MS = 180_000;
const DOCKER_TIMEOUT_MS = 30_000;
/** The tests' servers are named after the pid of their run, so that a later run finds them. */
const CONTAINER_PREFIX = 'beni-phonon-e2e-';

/**
 * Starts a Phonon server with scripts/phonon.sh, from the model that its setup prepared, on a free
 * port and without the presenter's voices. A server that BENI_PHONON_URL names is used as it is.
 * Returns the teardown that stops the server it started, or null when it started none.
 */
export async function setup(project: TestProject): Promise<(() => Promise<void>) | null> {
  const given = process.env.BENI_PHONON_URL;
  if (given !== undefined && given !== '') {
    project.provide('phononUrl', given);
    return null;
  }
  await removeAbandonedServers();
  const url = `http://127.0.0.1:${String(await findFreePort())}/v1`;
  const env = {
    ...process.env,
    BENI_PHONON_URL: url,
    BENI_PHONON_CONTAINER: `${CONTAINER_PREFIX}${String(process.pid)}`,
    BENI_PHONON_VOICE_DIR: '',
  };
  const started = await runPhononScript('start', env);
  if (!started.ok) {
    throw new Error(
      "The tests' Phonon server did not start: start Docker, and prepare Phonon with " +
        `scripts/phonon.sh setup. The script said: ${started.error}`,
    );
  }
  project.provide('phononUrl', url);
  return async () => {
    const stopped = await runPhononScript('stop', env);
    if (!stopped.ok) {
      throw new Error(`The tests' Phonon server did not stop. The script said: ${stopped.error}`);
    }
  };
}

function runPhononScript(
  command: 'start' | 'stop',
  env: NodeJS.ProcessEnv,
): Promise<ProcessResult> {
  return runProcess(join(ROOT, 'scripts', 'phonon.sh'), [command], {
    env,
    signal: AbortSignal.timeout(SCRIPT_TIMEOUT_MS),
  });
}

/**
 * Removes the servers of earlier runs that ended before their teardown, as on Ctrl-C. Without
 * Docker it finds none, and the start says why.
 */
async function removeAbandonedServers(): Promise<void> {
  const signal = AbortSignal.timeout(DOCKER_TIMEOUT_MS);
  const listed = await runProcess(
    'docker',
    ['ps', '-a', '--filter', 'label=beni-voice.phonon', '--format', '{{.Names}}'],
    { signal },
  );
  if (!listed.ok) {
    return;
  }
  const abandoned = listed.stdout
    .toString()
    .split('\n')
    .filter((name) => name.startsWith(CONTAINER_PREFIX))
    .filter((name) => !isProcessAlive(Number(name.slice(CONTAINER_PREFIX.length))));
  await Promise.all(abandoned.map((name) => runProcess('docker', ['rm', '-f', name], { signal })));
}

/** True when the process runs, even as another user's, whose signals are refused. */
function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return isRecord(error) && error.code === 'EPERM';
  }
}
