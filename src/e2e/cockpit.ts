import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { LEAD_MS } from '../adapters/nebi-intercom.ts';
import { waitUntil } from '../adapters/wait-until.ts';
import { encodeIntercomFrames, INTERCOM_FRAME_MS } from '../audio/intercom-frames.ts';
import { isRecord } from '../json.ts';
import { findFreePort, makeTestTempDir, ROOT } from './support.ts';

// What the end-to-end tests of the robot share of nebi-cockpit, which scripts/robot-cockpit.sh
// starts from the robot/ uv project: the cockpit, on a free port and in a folder of its own, and
// what it reports of the simulated robot. In simulator mode, no real robot is contacted.
//
// beni-voice never calls a route that moves the robot. Only this harness does, to put the simulated
// robot in the posture that a test needs: nebi-cockpit's simulator starts it standing, and Beni's
// eyes differ whether it stands or sits. It also presses the emergency stop of the simulated robot,
// and releases it, as a person does at the cockpit's page, so that a test has the robot paused.

/** The log that the cockpit script has nebi-cockpit write, in its run folder. */
const LOG_NAME = 'cockpit.log';

/** What nebi's telemetry names the posture of the simulated robot that sits, and that stands. */
const SEATED_POSTURE = 'FOLDED';
const STANDING_POSTURE = 'BALANCING';

/** How long the simulated robot may take to reach a posture once nebi-cockpit was told to. */
const POSTURE_REACHED_MS = 10_000;

/** How long the simulated robot may take to report its pause, or the end of it, once told to. */
const PAUSE_REPORTED_MS = 10_000;

/**
 * nebi-cockpit, as the cockpit script started it. What it reports is read from the cockpit itself,
 * never through a proxy that a test puts in front of it for beni-voice, so that the proxy records
 * none of the reads.
 */
export interface Cockpit {
  /** Where it listens, which is where beni-voice drives it, unless a test has a proxy in front. */
  readonly url: string;
  /**
   * The folder where the script keeps its log and its pid file, by which a new start of the script
   * finds that this cockpit runs.
   */
  readonly runDir: string;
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
  /**
   * Presses the emergency stop of the simulated robot, as a person does at the cockpit's page, and
   * waits until its telemetry says that it is paused. Only this harness presses it, never
   * beni-voice, which reads the pause and never moves the robot.
   */
  emergencyStop(): Promise<void>;
  /**
   * Releases the pause, as the cockpit's page does with Resume, and waits until its telemetry says
   * that the robot is no longer paused.
   */
  resume(): Promise<void>;
  /** Whether the simulated robot's telemetry says that it is paused. */
  fetchIsPaused(): Promise<boolean>;
  /** Stops it, as the script does, then removes its folder, which holds its log. */
  stop(): void;
}

export interface CockpitOptions {
  /**
   * Whether nebi-cockpit plays the robot itself, which is the default. Without it, it waits for a
   * robot to be connected from its page, and contacts none itself.
   */
  readonly simulator?: boolean;
  /**
   * Whether the simulated robot's microphone hears what is said through its intercom, 360 ms later
   * and at 0.6 of its level, which is the default and the harder case for a client that listens
   * while it speaks. The real robot gave back nothing of a short phrase in 11 tries of 12
   * (mmaudet/nebi#94), so a test of what Beni hears while it speaks leaves the echo out. It holds
   * for a simulator that is connected from the page later too.
   */
  readonly intercomEcho?: boolean;
}

/**
 * Starts nebi-cockpit with the cockpit script, on a free port of 127.0.0.1 and in a new temporary
 * folder. A start that fails stops what it started, removes the folder and throws what the script
 * said. The simulator starts the robot standing, so the harness sits it down, folded, which is how
 * the robot's tests have always seen it: Beni shows its colors on a robot that sits, and leaves the
 * eyes of a robot that stands to the robot, whatever it shows. A test that needs it standing stands
 * it.
 */
export async function startCockpit({
  simulator = true,
  intercomEcho = true,
}: CockpitOptions = {}): Promise<Cockpit> {
  const url = `http://127.0.0.1:${String(await findFreePort())}`;
  const runDir = makeTestTempDir();
  const settings: CockpitSettings = {
    url,
    runDir,
    simulator,
    intercomEcho: intercomEcho ? 'on' : 'off',
  };
  const stop = (): void => {
    try {
      runCockpitScriptOrThrow('stop', settings);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  };
  try {
    runCockpitScriptOrThrow('start', settings);
  } catch (error: unknown) {
    stop();
    throw error;
  }
  const cockpit: Cockpit = {
    url,
    runDir,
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
    emergencyStop: () => pauseSimulatedRobot(url, 'estop', true),
    resume: () => pauseSimulatedRobot(url, 'resume', false),
    fetchIsPaused: () => fetchIsPaused(url),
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

/** What a test may ask of talkOnTheIntercom besides the frames to say. */
export interface TalkOptions {
  /**
   * Awaited once the client has the speaker, before the first frame is sent: a test that listens to
   * the microphone reads from it where the microphone is when the frames begin, and may let them
   * begin later.
   */
  readonly beforeTheFirstFrame?: () => Promise<void>;
}

/**
 * Says the frames on nebi-cockpit's intercom as a second client does, such as the cockpit's own
 * page: it starts the intercom, takes the speaker, sends each frame shortly before its time, and
 * lets the speaker go once the last one has played. The simulator plays them on its speaker.
 * Whether its microphone hears them back, 360 ms later and at 0.6 of their level, depends on how
 * the cockpit was started: it does, unless the cockpit was started without the echo of its
 * intercom. A test that listens to the microphone meanwhile learns when the frames begin from
 * beforeTheFirstFrame, whatever the handshake of the intercom took.
 */
export async function talkOnTheIntercom(
  cockpitUrl: string,
  frames: readonly Uint8Array[],
  { beforeTheFirstFrame }: TalkOptions = {},
): Promise<void> {
  const socket = new WebSocket(`${cockpitUrl.replace('http:', 'ws:')}/ws/intercom`);
  socket.binaryType = 'arraybuffer';
  const states: Readonly<Record<string, unknown>>[] = [];
  socket.addEventListener('message', (event) => {
    const data: unknown = event.data;
    if (typeof data === 'string') {
      const message: unknown = JSON.parse(data);
      if (isRecord(message) && message.type === 'state') {
        states.push(message);
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => {
      resolve();
    });
    socket.addEventListener('error', () => {
      reject(new Error("the test could not reach nebi-cockpit's intercom"));
    });
  });
  try {
    socket.send(JSON.stringify({ type: 'start' }));
    if (!(await waitUntil(() => states.some((state) => state.joined === true), 5_000))) {
      throw new Error("nebi-cockpit's intercom did not start for the test's client");
    }
    socket.send(JSON.stringify({ type: 'talk', on: true }));
    if (!(await waitUntil(() => states.some((state) => state.talking === true), 5_000))) {
      throw new Error("nebi-cockpit did not give the test's client the speaker");
    }
    await beforeTheFirstFrame?.();
    const startedAt = Date.now();
    for (const [index, frame] of frames.entries()) {
      await sleep(Math.max(0, startedAt + index * INTERCOM_FRAME_MS - LEAD_MS - Date.now()));
      socket.send(frame);
    }
    await sleep(Math.max(0, startedAt + frames.length * INTERCOM_FRAME_MS - Date.now()));
    socket.send(JSON.stringify({ type: 'talk', on: false }));
    socket.send(JSON.stringify({ type: 'stop' }));
  } finally {
    socket.close();
  }
}

/**
 * Where the cockpit script runs nebi-cockpit, whether with its simulator, and with which value of
 * its echo setting: on or off, or, for a test of what the script refuses, another.
 */
export interface CockpitSettings {
  readonly url: string;
  readonly runDir: string;
  readonly simulator: boolean;
  readonly intercomEcho: string;
}

/** How a run of the cockpit script ended, and what it said on its standard output and error. */
export interface ScriptRun {
  readonly status: number | null;
  readonly output: string;
}

/**
 * Runs the cockpit script with these settings, and tells how it ended and what it said. Each
 * setting is always given to the script, and wins over what the shell of the run holds for it, so
 * that a test that does not ask for one gets its default.
 */
export function runCockpitScript(command: 'start' | 'stop', settings: CockpitSettings): ScriptRun {
  const run = spawnSync(join(ROOT, 'scripts/robot-cockpit.sh'), [command], {
    cwd: ROOT,
    env: {
      ...process.env,
      BENI_COCKPIT_URL: settings.url,
      BENI_COCKPIT_RUN_DIR: settings.runDir,
      BENI_COCKPIT_SIM: settings.simulator ? 'on' : 'off',
      BENI_COCKPIT_INTERCOM_ECHO: settings.intercomEcho,
    },
    encoding: 'utf8',
  });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

/** Runs the cockpit script like runCockpitScript does; a failure throws, failing the test. */
function runCockpitScriptOrThrow(command: 'start' | 'stop', settings: CockpitSettings): void {
  const run = runCockpitScript(command, settings);
  if (run.status !== 0) {
    throw new Error(`scripts/robot-cockpit.sh ${command} failed:\n${run.output}`);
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

/**
 * Has nebi-cockpit press the emergency stop of the simulated robot, or release it, then waits until
 * its telemetry says that the robot is paused or not; a refusal, or a robot that does not report it
 * in time, throws.
 */
async function pauseSimulatedRobot(
  url: string,
  route: 'estop' | 'resume',
  isPaused: boolean,
): Promise<void> {
  const response = await fetch(`${url}/api/motion/${route}`, { method: 'POST' });
  if (!response.ok) {
    throw new Error(
      `nebi-cockpit refused /api/motion/${route} for the simulated robot: ${String(response.status)} ${await response.text()}`,
    );
  }
  if (!(await waitUntil(async () => (await fetchIsPaused(url)) === isPaused, PAUSE_REPORTED_MS))) {
    throw new Error(
      `the simulated robot did not report that it is ${isPaused ? '' : 'no longer '}paused ` +
        `${String(PAUSE_REPORTED_MS / 1_000)} s after nebi-cockpit was told to ${route}`,
    );
  }
}

/** Whether nebi's telemetry says that the simulated robot is paused, which it does not before it reports. */
async function fetchIsPaused(url: string): Promise<boolean> {
  const status = await fetchJson(`${url}/api/status`);
  const telemetry = isRecord(status) ? status.telemetry : null;
  return isRecord(telemetry) && telemetry.is_paused === true;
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
