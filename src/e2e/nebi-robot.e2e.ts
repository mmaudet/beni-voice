import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeNebiBody } from '../adapters/nebi-body.ts';
import { makePhononVoice } from '../adapters/phonon-voice.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { waitUntil } from '../adapters/wait-until.ts';
import { encodeIntercomFrames, INTERCOM_FRAME_MS } from '../audio/intercom-frames.ts';
import type { Config } from '../config.ts';
import type { LogFields, RobotBody, Synthesis } from '../conversation/ports.ts';
import { gatherSpeech } from '../conversation/speech.ts';
import { isRecord } from '../json.ts';
import { fetchTestConfig, findFreePort, ROOT, THREE_SENTENCES } from './support.ts';

// End-to-end tests of the nebi robot backend, against the real nebi-cockpit that
// scripts/robot-cockpit.sh starts from the robot/ uv project, in simulator mode: no real robot is
// contacted. Beni's audio comes from the real Phonon server that the end-to-end setup starts.

/** The simulated robot's microphone plays back what it is sent, 0.6 as loud, 360 ms later. */
const ECHO_DELAY_MS = 360;

/** A frame of the microphone this loud, in root mean square, holds more than the room's noise. */
const LOUD_FRAME_RMS = 1_000;

/** An HMS fault that the simulator raises on request, as nebi-cockpit's own default. */
const SIMULATED_FAULT = { code: '0x01010001', instance: 0 };

/** How long a resumed robot may take to show Beni's LEDs again: the body reads its mode each 0.5 s. */
const RESUME_SHOWN_MS = 5_000;

let config: Config;
let cockpitUrl: string;
let runDir: string;

beforeAll(async () => {
  config = await fetchTestConfig();
  cockpitUrl = `http://127.0.0.1:${String(await findFreePort())}`;
  runDir = mkdtempSync(join(tmpdir(), 'beni-voice-cockpit-'));
  runCockpitScript('start', { url: cockpitUrl, runDir, simulator: true });
}, 120_000);

afterAll(() => {
  runCockpitScript('stop', { url: cockpitUrl, runDir, simulator: true });
  rmSync(runDir, { recursive: true, force: true });
});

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

describe('the cockpit script', () => {
  // nebi-cockpit then waits for a robot to be connected from its page, and contacts none itself.
  it('starts nebi-cockpit without its simulator, for the real robot, when told to', async () => {
    const settings = {
      url: `http://127.0.0.1:${String(await findFreePort())}`,
      runDir: mkdtempSync(join(tmpdir(), 'beni-voice-cockpit-')),
      simulator: false,
    };
    try {
      runCockpitScript('start', settings);

      const status: unknown = await (await fetch(`${settings.url}/api/status`)).json();

      expect(status).toMatchObject({ connected: false, connection: { flow: 'disconnected' } });
    } finally {
      runCockpitScript('stop', settings);
      rmSync(settings.runDir, { recursive: true, force: true });
    }
  });
});

interface LogRecord {
  readonly event: string;
  readonly fields: LogFields;
}

/** The body, for a session that the caller ends, whose logs go to logs. */
function makeBody(options: {
  readonly url?: string;
  readonly session: AbortController;
  readonly render?: () => Promise<Synthesis>;
  readonly logs?: LogRecord[];
}): RobotBody {
  const logs = options.logs ?? [];
  const log = (event: string, fields: LogFields = {}): void => {
    logs.push({ event, fields });
  };
  return makeNebiBody({
    url: options.url ?? cockpitUrl,
    signal: options.session.signal,
    logger: { info: log, warn: log, error: log },
    clock: SYSTEM_CLOCK,
    renderSpeech:
      options.render ?? (() => Promise.resolve({ ok: false, error: 'no voice in this test' })),
  });
}

/** Renders the text with Phonon, as the voice chain would, or throws. */
async function renderWithPhonon(text: string, signal: AbortSignal): Promise<Uint8Array> {
  const voice = makePhononVoice({
    url: config.voices.phononUrl,
    voices: config.voices.phonon,
    limits: { firstSamplesLimitMs: 4_000, pieceGapLimitMs: 4_000, wholeLimitMs: null },
    signal,
  });
  const speech = await gatherSpeech(voice.synthesize(text, 'fr'));
  if (!speech.ok) {
    throw new Error(`Phonon did not speak: ${speech.error}`);
  }
  return speech.wav;
}

/** How many frames of audio nebi-cockpit has sent to the robot so far. */
async function fetchFramesSentToTheRobot(): Promise<number> {
  const response = await fetch(`${cockpitUrl}/api/audio/intercom`);
  const status: unknown = await response.json();
  if (!isRecord(status) || typeof status.tx_frames !== 'number') {
    throw new Error(`nebi-cockpit's intercom status has no tx_frames: ${JSON.stringify(status)}`);
  }
  return status.tx_frames;
}

/** A frame of the robot's microphone, and when it came. */
interface HeardFrame {
  readonly at: number;
  readonly rms: number;
}

/**
 * A second client of the intercom, as a person at the cockpit's page: it starts the intercom too,
 * and hears the simulated robot's microphone, which plays back what the robot is sent.
 */
interface RobotListener {
  /** The share of the frames heard between the two times that are louder than the room. */
  loudShareBetween(from: number, to: number): number;
  close(): void;
}

async function listenToTheRobot(): Promise<RobotListener> {
  const heard: HeardFrame[] = [];
  const socket = new WebSocket(`${cockpitUrl.replace('http:', 'ws:')}/ws/intercom`);
  socket.binaryType = 'arraybuffer';
  socket.addEventListener('message', (event) => {
    const data: unknown = event.data;
    if (data instanceof ArrayBuffer) {
      const samples = new Int16Array(data);
      let sum = 0;
      for (const sample of samples) {
        sum += sample * sample;
      }
      heard.push({ at: Date.now(), rms: Math.sqrt(sum / Math.max(1, samples.length)) });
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
  socket.send(JSON.stringify({ type: 'start' }));
  return {
    loudShareBetween: (from, to) => {
      const frames = heard.filter(({ at }) => at >= from && at < to);
      const loud = frames.filter(({ rms }) => rms > LOUD_FRAME_RMS);
      return frames.length === 0 ? 0 : loud.length / frames.length;
    },
    close: () => {
      socket.send(JSON.stringify({ type: 'stop' }));
      socket.close();
    },
  };
}

describe("Beni's voice, through nebi-cockpit's simulated robot", () => {
  it('says a Phonon phrase that the robot plays whole, as its microphone hears it back', async () => {
    const session = new AbortController();
    const listener = await listenToTheRobot();
    try {
      const wav = await renderWithPhonon(THREE_SENTENCES, session.signal);
      const audio = encodeIntercomFrames(wav);
      const frameCount = audio.ok ? audio.frames.length : 0;
      const body = makeBody({ session, render: () => Promise.resolve({ ok: true, wav }) });
      // The room, before Beni speaks, for as long as the phrase lasts.
      const roomFrom = Date.now();
      await sleep(frameCount * INTERCOM_FRAME_MS);
      const sentBefore = await fetchFramesSentToTheRobot();

      const startedAt = Date.now();
      const said = await body.say(THREE_SENTENCES);
      const endedAt = Date.now();
      await sleep(ECHO_DELAY_MS + 500);

      expect(said).toEqual({ ok: true, completed: true });
      expect((await fetchFramesSentToTheRobot()) - sentBefore).toBe(frameCount);
      // The phrase took as long to send as it lasts, as it was paced as it plays.
      expect(endedAt - startedAt).toBeGreaterThanOrEqual(frameCount * INTERCOM_FRAME_MS - 100);
      const room = listener.loudShareBetween(roomFrom, startedAt);
      const phrase = listener.loudShareBetween(startedAt + ECHO_DELAY_MS, endedAt + ECHO_DELAY_MS);
      // The room's chirp makes about 0.05 of its frames loud, and the phrase's echo about 0.57.
      expect(phrase).toBeGreaterThan(room + 0.2);
    } finally {
      listener.close();
      session.abort();
    }
  });

  it('cuts the phrase at a cancel, and reports it cut', async () => {
    const session = new AbortController();
    try {
      const wav = await renderWithPhonon(THREE_SENTENCES, session.signal);
      const audio = encodeIntercomFrames(wav);
      const frameCount = audio.ok ? audio.frames.length : 0;
      const body = makeBody({ session, render: () => Promise.resolve({ ok: true, wav }) });
      const sentBefore = await fetchFramesSentToTheRobot();

      const said = body.say(THREE_SENTENCES);
      await sleep(1_000);
      expect(await body.cancelSpeech()).toEqual({ ok: true });

      expect(await said).toEqual({ ok: true, completed: false });
      const sent = (await fetchFramesSentToTheRobot()) - sentBefore;
      expect(sent).toBeGreaterThan(0);
      expect(sent).toBeLessThan(frameCount);
    } finally {
      session.abort();
    }
  });

  it('gets ready with the simulated robot, and says what to do without a cockpit', async () => {
    const session = new AbortController();
    try {
      expect(await makeBody({ session }).prepare()).toEqual({ ok: true });

      const unreachable = `http://127.0.0.1:${String(await findFreePort())}`;
      const prepared = await makeBody({ url: unreachable, session }).prepare();

      expect(prepared.ok).toBe(false);
      const error = prepared.ok ? '' : prepared.error;
      expect(error).toContain('scripts/robot-cockpit.sh start');
      expect(error).toContain('nebi setup-wifi');
    } finally {
      session.abort();
    }
  });
});

describe("Beni's LEDs, through nebi-cockpit's simulated robot", () => {
  it("shows each of Beni's colors and off, then hands the LEDs back to the robot", async () => {
    const session = new AbortController();
    try {
      const body = makeBody({ session });

      expect(await body.lightLeds('soft-white')).toEqual({ ok: true });
      expect(await fetchEyes()).toMatchObject({ mode: 'color', rgbw: [64, 43, 17, 45] });
      expect(await body.lightLeds('blue')).toEqual({ ok: true });
      expect(await fetchEyes()).toMatchObject({ mode: 'color', rgbw: [0, 60, 255, 0] });
      expect(await body.lightLeds('amber')).toEqual({ ok: true });
      expect(await fetchEyes()).toMatchObject({ mode: 'color', rgbw: [255, 110, 0, 0] });
      expect(await body.turnLedsOff()).toEqual({ ok: true });
      expect(await fetchEyes()).toMatchObject({ mode: 'color', rgbw: [0, 0, 0, 0] });
      expect(await body.releaseLeds()).toEqual({ ok: true });
      expect(await fetchEyes()).toMatchObject({ mode: 'firmware' });
    } finally {
      session.abort();
    }
  });

  it('leaves them alone while the robot is faulted, then shows the last change', async () => {
    const session = new AbortController();
    const logs: LogRecord[] = [];
    try {
      const body = makeBody({ session, logs });
      expect(await body.lightLeds('blue')).toEqual({ ok: true });

      await postToTheCockpit('/api/system/hms/inject_sim_fault', SIMULATED_FAULT);
      const isFaulted = async (): Promise<boolean> => (await fetchActiveFaults()) > 0;
      expect(await waitUntil(isFaulted, 5_000, 100)).toBe(true);
      expect(await body.lightLeds('amber')).toEqual({ ok: true });
      expect(logs).toContainEqual({
        event: 'leds_skipped',
        fields: { leds: 'amber', mode: 'FAULT' },
      });
      expect(await fetchEyes()).toMatchObject({ mode: 'color', rgbw: [0, 60, 255, 0] });

      await postToTheCockpit('/api/system/hms/clear', SIMULATED_FAULT);

      const restored = (): boolean => logs.some(({ event }) => event === 'leds_restored');
      expect(await waitUntil(restored, RESUME_SHOWN_MS, 100)).toBe(true);
      expect(await fetchEyes()).toMatchObject({ mode: 'color', rgbw: [255, 110, 0, 0] });
    } finally {
      session.abort();
      // The cockpit refuses to clear a fault that is cleared already.
      if ((await fetchActiveFaults()) > 0) {
        await postToTheCockpit('/api/system/hms/clear', SIMULATED_FAULT);
      }
    }
  });
});

async function postToTheCockpit(path: string, payload: object): Promise<void> {
  const response = await fetch(`${cockpitUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error(
      `nebi-cockpit refused ${path}: ${String(response.status)} ${await response.text()}`,
    );
  }
}

/** How many faults the simulated robot reports. */
async function fetchActiveFaults(): Promise<number> {
  const response = await fetch(`${cockpitUrl}/api/status`);
  const status: unknown = await response.json();
  const telemetry = isRecord(status) ? status.telemetry : null;
  const faults = isRecord(telemetry) ? telemetry.hms_alerts : null;
  return Array.isArray(faults) ? faults.length : 0;
}

/** What the simulated robot's eyes show, as nebi-cockpit reports it. */
async function fetchEyes(): Promise<unknown> {
  const response = await fetch(`${cockpitUrl}/api/eyes`);
  const eyes: unknown = await response.json();
  return isRecord(eyes) ? eyes.status : null;
}
