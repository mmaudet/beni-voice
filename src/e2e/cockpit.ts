import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { waitUntil } from '../adapters/wait-until.ts';
import { encodeIntercomFrames } from '../audio/intercom-frames.ts';
import { isRecord } from '../json.ts';
import { findFreePort, makeTestTempDir, ROOT } from './support.ts';

// What the end-to-end tests of the robot share of nebi-cockpit, which scripts/robot-cockpit.sh
// starts from the robot/ uv project: the cockpit, on a free port and in a folder of its own, and
// what it reports of the simulated robot. In simulator mode, no real robot is contacted.
//
// beni-voice never calls a route that moves the robot. Only this harness does, to put the simulated
// robot in the posture that a test needs: nebi-cockpit's simulator starts it standing, and Beni's
// eyes differ whether it stands or sits.

/** The log that the cockpit script has nebi-cockpit write, in its run folder. */
const LOG_NAME = 'cockpit.log';

/** What nebi's telemetry names the posture of the simulated robot that sits, and that stands. */
const SEATED_POSTURE = 'FOLDED';
const STANDING_POSTURE = 'BALANCING';

/** How long the simulated robot may take to reach a posture once nebi-cockpit was told to. */
const POSTURE_REACHED_MS = 10_000;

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
  /**
   * Stands the simulated robot up, as a person does at the cockpit's page, and waits until its
   * telemetry says that it balances. Only this harness moves the robot, never beni-voice.
   */
  stand(): Promise<void>;
  /** Sits the simulated robot down, folded, and waits until its telemetry says so. */
  sit(): Promise<void>;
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
 * said. The simulator starts the robot standing, so the harness sits it down, folded, which is how
 * the robot's tests have always seen it: Beni shows its soft white on a robot that sits, and leaves
 * the eyes of a robot that stands to the robot. A test that needs it standing stands it.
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
  const cockpit: Cockpit = {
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
    stand: () => moveSimulatedRobot(url, 'stand', STANDING_POSTURE),
    sit: () => moveSimulatedRobot(url, 'sit', SEATED_POSTURE),
    stop,
  };
  if (simulator) {
    try {
      await cockpit.sit();
    } catch (error: unknown) {
      stop();
      throw error;
    }
  }
  return cockpit;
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

/**
 * Has nebi-cockpit stand or sit the simulated robot, then waits until its telemetry names the
 * posture that the motion leads to; a refusal, or a robot that does not get there in time, throws.
 */
async function moveSimulatedRobot(
  url: string,
  motion: 'stand' | 'sit',
  posture: string,
): Promise<void> {
  const response = await fetch(`${url}/api/motion/${motion}`, { method: 'POST' });
  if (!response.ok) {
    throw new Error(
      `nebi-cockpit refused to ${motion} the simulated robot: ${String(response.status)} ${await response.text()}`,
    );
  }
  const isThere = async (): Promise<boolean> => (await fetchPosture(url)) === posture;
  if (!(await waitUntil(isThere, POSTURE_REACHED_MS))) {
    throw new Error(
      `the simulated robot was not ${posture} ${String(POSTURE_REACHED_MS / 1_000)} s after nebi-cockpit was told to ${motion}; ` +
        `its posture is ${String(await fetchPosture(url))}`,
    );
  }
}

/** What nebi's telemetry names the posture of the simulated robot, or null if it names none. */
async function fetchPosture(url: string): Promise<string | null> {
  const status = await fetchJson(`${url}/api/status`);
  const telemetry = isRecord(status) ? status.telemetry : null;
  const posture = isRecord(telemetry) ? telemetry.posture_name : null;
  return typeof posture === 'string' ? posture : null;
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url);
  const body: unknown = await response.json();
  return body;
}
