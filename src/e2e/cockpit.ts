import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { encodeIntercomFrames } from '../audio/intercom-frames.ts';
import { isRecord } from '../json.ts';
import { findFreePort, makeTestTempDir, ROOT } from './support.ts';

// What the end-to-end tests of the robot share of nebi-cockpit, which scripts/robot-cockpit.sh
// starts from the robot/ uv project: the cockpit, on a free port and in a folder of its own, and
// what it reports of the simulated robot. In simulator mode, no real robot is contacted.

/** The log that the cockpit script has nebi-cockpit write, in its run folder. */
const LOG_NAME = 'cockpit.log';

/**
 * nebi-cockpit, as the cockpit script started it. What it reports is read from the cockpit itself,
 * never through a proxy that a test puts in front of it for beni-voice, so that the proxy records
 * none of the reads.
 */
export interface Cockpit {
  /** Where it listens, which is where beni-voice drives it, unless a test has a proxy in front. */
  readonly url: string;
  /** What it has logged so far. */
  readLog(): string;
  /** What the simulated robot's eyes show. */
  fetchEyes(): Promise<unknown>;
  /** How many frames of the eyes it has sent to the robot so far, a held color's included. */
  fetchEyeFramesSent(): Promise<number>;
  /** How many frames of audio it has sent to the robot so far. */
  fetchFramesSent(): Promise<number>;
  /**
   * Whether it has the robot talk. Beni's talk holds the microphone of the cockpit's speaker from
   * its talk on to its talk off, which /api/voice/status reports as mic_held. The intercom's own
   * status says nothing of it: only the state that a client is sent of itself has a talking flag.
   */
  fetchIsTalking(): Promise<boolean>;
  /** Stops it, as the script does, then removes its folder, which holds its log. */
  stop(): void;
}

export interface CockpitOptions {
  /**
   * Whether nebi-cockpit plays the robot itself, which is the default. Without it, it waits for a
   * robot to be connected from its page, and contacts none itself.
   */
  readonly simulator?: boolean;
}

/**
 * Starts nebi-cockpit with the cockpit script, on a free port of 127.0.0.1 and in a new temporary
 * folder. A start that fails stops what it started, removes the folder and throws what the script
 * said.
 */
export async function startCockpit({ simulator = true }: CockpitOptions = {}): Promise<Cockpit> {
  const url = `http://127.0.0.1:${String(await findFreePort())}`;
  const runDir = makeTestTempDir();
  const settings: CockpitSettings = { url, runDir, simulator };
  const stop = (): void => {
    try {
      runCockpitScript('stop', settings);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  };
  try {
    runCockpitScript('start', settings);
  } catch (error: unknown) {
    stop();
    throw error;
  }
  return {
    url,
    readLog: () => readFileSync(join(runDir, LOG_NAME), 'utf8'),
    fetchEyes: async () => {
      const eyes = await fetchJson(`${url}/api/eyes`);
      return isRecord(eyes) ? eyes.status : null;
    },
    fetchEyeFramesSent: async () => {
      const eyes = await fetchJson(`${url}/api/eyes`);
      const status = isRecord(eyes) ? eyes.status : null;
      if (!isRecord(status) || typeof status.frames_sent !== 'number') {
        throw new Error(`nebi-cockpit's eyes status has no frames_sent: ${JSON.stringify(eyes)}`);
      }
      return status.frames_sent;
    },
    fetchFramesSent: async () => {
      const status = await fetchJson(`${url}/api/audio/intercom`);
      if (!isRecord(status) || typeof status.tx_frames !== 'number') {
        throw new Error(
          `nebi-cockpit's intercom status has no tx_frames: ${JSON.stringify(status)}`,
        );
      }
      return status.tx_frames;
    },
    fetchIsTalking: async () => {
      const status = await fetchJson(`${url}/api/voice/status`);
      return isRecord(status) && status.mic_held === true;
    },
    stop,
  };
}

/**
 * How many frames of the intercom the body cuts the WAV into, to send them to the robot one by
 * one, which fetchFramesSent counts as they are sent. None for a WAV that cannot be cut.
 */
export function countIntercomFrames(wav: Uint8Array): number {
  const audio = encodeIntercomFrames(wav);
  return audio.ok ? audio.frames.length : 0;
}

/** Where the cockpit script runs nebi-cockpit, and whether with its simulator. */
interface CockpitSettings {
  readonly url: string;
  readonly runDir: string;
  readonly simulator: boolean;
}

/** Runs the cockpit script with these settings; a failure throws, failing the test. */
function runCockpitScript(command: 'start' | 'stop', settings: CockpitSettings): void {
  const run = spawnSync(join(ROOT, 'scripts/robot-cockpit.sh'), [command], {
    cwd: ROOT,
    env: {
      ...process.env,
      BENI_COCKPIT_URL: settings.url,
      BENI_COCKPIT_RUN_DIR: settings.runDir,
      BENI_COCKPIT_SIM: settings.simulator ? 'on' : 'off',
    },
    encoding: 'utf8',
  });
  if (run.status !== 0) {
    throw new Error(`scripts/robot-cockpit.sh ${command} failed:\n${run.stdout}${run.stderr}`);
  }
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url);
  const body: unknown = await response.json();
  return body;
}
