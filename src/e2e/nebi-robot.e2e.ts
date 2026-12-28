import { readdirSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { makeNebiBody } from '../adapters/nebi-body.ts';
import { makeNebiIntercom } from '../adapters/nebi-intercom.ts';
import { makePhononVoice } from '../adapters/phonon-voice.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { waitUntil } from '../adapters/wait-until.ts';
import {
  INTERCOM_FRAME_BYTES,
  INTERCOM_FRAME_MS,
  INTERCOM_FRAME_SAMPLES,
  INTERCOM_SAMPLE_RATE,
} from '../audio/intercom-frames.ts';
import type { Config } from '../config.ts';
import type { LogFields, RobotBody, Synthesis } from '../conversation/ports.ts';
import { gatherSpeech } from '../conversation/speech.ts';
import { isRecord } from '../json.ts';
import {
  type Cockpit,
  countIntercomFrames,
  runCockpitScript,
  startCockpit,
  talkOnTheIntercom,
} from './cockpit.ts';
import {
  describeLoad,
  fetchTestConfig,
  findFreePort,
  makeTestTempDir,
  THREE_SENTENCES,
} from './support.ts';

// End-to-end tests of the robot body that drives nebi-cockpit, against the real nebi-cockpit that
// scripts/robot-cockpit.sh starts from the robot/ uv project, in simulator mode: no real robot is
// contacted. Beni's audio comes from the real Phonon server that the end-to-end setup starts.

/** The simulated robot's microphone plays back what it is sent, 0.6 as loud, 360 ms later. */
const ECHO_DELAY_MS = 360;

/** A frame of the microphone this loud, in root mean square, holds more than the room's noise. */
const LOUD_FRAME_RMS = 1_000;

/** An HMS alert that the simulator raises on request, by its code in nebi's fault table. */
interface SimulatedAlert {
  readonly code: string;
  readonly instance: number;
}

/** A fatal alert, a motor fault, and a warning, a battery under 10 %, in nebi's fault table. */
const SIMULATED_FATAL_ALERT: SimulatedAlert = { code: '0xF0030201', instance: 0 };
const SIMULATED_WARNING: SimulatedAlert = { code: '0xF0010006', instance: 0 };

/** How long the simulated robot may take to report an alert that it was told to raise. */
const ALERT_RAISED_MS = 5_000;

/** How long a resumed robot may take to show Beni's LEDs again: the body reads its mode each 0.5 s. */
const RESUME_SHOWN_MS = 5_000;

/** How long a robot that sat down may take to show Beni's LEDs: the body reads its posture each 0.5 s. */
const POSTURE_SHOWN_MS = 5_000;

/**
 * How long a robot in emergency stop may take to show its own eyes, which Beni hands back to it: the
 * body reads its mode each 0.5 s, and the hand-back is one more request.
 */
const STOP_SHOWN_MS = 5_000;

/** How long a test waits to see that the body does nothing: three of its checks, 0.5 s apart. */
const NOTHING_HAPPENS_MS = 1_500;

/** A check so long that none comes within a test, for the tests that no check may come before. */
const NO_CHECK_MS = 600_000;

/** What the simulated robot's eyes show, in red, green, blue and white, for these two colors. */
const SOFT_WHITE_RGBW = [64, 43, 17, 45];
const AMBER_RGBW = [255, 110, 0, 0];

let config: Config;
let cockpit: Cockpit;

beforeAll(async () => {
  config = await fetchTestConfig();
  cockpit = await startCockpit();
}, 120_000);

afterAll(() => {
  cockpit.stop();
});

describe('the cockpit script', () => {
  // nebi-cockpit then waits for a robot to be connected from its page, and contacts none itself.
  it('starts nebi-cockpit without its simulator, for the real robot, when told to', async () => {
    const withoutSimulator = await startCockpit({ simulator: false });
    try {
      const status: unknown = await (await fetch(`${withoutSimulator.url}/api/status`)).json();

      expect(status).toMatchObject({ connected: false, connection: { flow: 'disconnected' } });
    } finally {
      withoutSimulator.stop();
    }
  });

  // The default is the harder case for a client that listens while it speaks, which the real robot
  // seldom gave: in 11 tries of 12, its microphone gave back nothing of a short phrase
  // (mmaudet/nebi#94). So this test, and the two after it, tell the echo from the room's own sounds.
  it("starts nebi-cockpit's simulator with the echo of its intercom, unless told to leave it out", async () => {
    expect(await countLoudFramesAfterATone(cockpit)).toBeGreaterThanOrEqual(TONE_FRAMES / 2);
  });

  it("starts nebi-cockpit's simulator without the echo of its intercom, when told to", async () => {
    const withoutEcho = await startCockpit({ intercomEcho: false });
    try {
      expect(await countLoudFramesAfterATone(withoutEcho)).toBe(0);
    } finally {
      withoutEcho.stop();
    }
  });

  // The cockpit that the script starts without a robot has no simulator yet: the one that its page
  // connects later has no echo either, as the script was told.
  it('leaves the echo out of a simulator that is connected after nebi-cockpit started without one', async () => {
    const withoutSimulator = await startCockpit({ simulator: false, intercomEcho: false });
    try {
      await postToTheCockpit('/api/connection', { mode: 'simulator' }, withoutSimulator.url);

      expect(await countLoudFramesAfterATone(withoutSimulator)).toBe(0);
    } finally {
      withoutSimulator.stop();
    }
  });

  // A typo must not pass for "on", which would start a cockpit that plays a test's tone back to it.
  // The script refuses it before it looks at what runs where it is asked to start: nothing, something
  // that is not its cockpit, or its own cockpit, which goes on.
  it('refuses a value of the echo that is neither on nor off, and starts nothing', async () => {
    const freeUrl = `http://127.0.0.1:${String(await findFreePort())}`;
    const nothingRuns = { url: freeUrl, runDir: makeTestTempDir() };
    const somethingElseListens = { url: cockpit.url, runDir: makeTestTempDir() };
    const itsCockpitRuns = { url: cockpit.url, runDir: cockpit.runDir };
    try {
      for (const [where, place] of Object.entries({
        nothingRuns,
        somethingElseListens,
        itsCockpitRuns,
      })) {
        const run = runCockpitScript('start', {
          ...place,
          simulator: true,
          intercomEcho: 'banana',
        });

        expect(run.status, where).toBe(1);
        expect(run.output, where).toContain(
          'BENI_COCKPIT_INTERCOM_ECHO must be on or off, not banana',
        );
      }
      expect(readdirSync(nothingRuns.runDir)).toEqual([]);
      expect(readdirSync(somethingElseListens.runDir)).toEqual([]);
      await expect(fetch(`${nothingRuns.url}/api/status`)).rejects.toThrow();
      expect((await fetch(`${cockpit.url}/api/status`)).ok).toBe(true);
    } finally {
      // A script that took the typo for a value would have started a cockpit where nothing ran.
      runCockpitScript('stop', { ...nothingRuns, simulator: true, intercomEcho: 'on' });
      rmSync(nothingRuns.runDir, { recursive: true, force: true });
      rmSync(somethingElseListens.runDir, { recursive: true, force: true });
    }
  });
});

/**
 * How many frames of the intercom the tone is, as long as 0.5 s: the simulator gives it back as
 * many frames loud, 360 ms later, when it echoes.
 */
const TONE_FRAMES = 25;

/** The tone's frequency, in hertz, and its peak, in sixteen-bit samples: a clear sound. */
const TONE_HZ = 440;
const TONE_PEAK = 9_000;

/**
 * The simulated robot's microphone gives a chirp of 200 ms, ten frames, every 3 s, 150 frames: the
 * first with its first frame, which the first client of the intercom hears from its start.
 */
const CHIRP_PERIOD_FRAMES = 150;

/**
 * How far from a chirp, in frames, the tone and the frames that are read from it keep. After a
 * chirp, because Opus rings when the echo of a tone comes with it, as nebi's own test of the echo
 * found, so the tone comes well after the chirp's ten frames. Before the next, to allow for a
 * listener that missed the first frames of the microphone, whose count then meets that chirp that
 * many frames sooner than the period says.
 */
const FRAMES_FROM_A_CHIRP = 25;

/** The delay of the echo, in frames of the intercom: the simulator buffers that many first. */
const ECHO_DELAY_FRAMES = ECHO_DELAY_MS / INTERCOM_FRAME_MS;

/**
 * How many frames of the microphone, given but not counted yet, the listener may be behind when the
 * tone begins, before the echo slips out of the frames that are read: half a second, which a test
 * process on a busy machine may be late by.
 */
const LISTENER_LAG_FRAMES = 25;

/**
 * How many frames of the microphone are read from the tone on: as many as the tone and the delay
 * of its echo, which is where the echo ends, and the listener's lag to spare. The tone begins
 * where all of them end before the next chirp (isBetweenChirps).
 */
const FRAMES_FROM_THE_TONE = TONE_FRAMES + ECHO_DELAY_FRAMES + LISTENER_LAG_FRAMES;

/**
 * How long the test waits for the microphone to give the frames that it needs: those up to where
 * the tone may begin, before the tone, and those up to the end of the frames that are read from it,
 * after the tone.
 */
const MICROPHONE_FRAMES_MS = 10_000;

/** The tone, as the frames that nebi-cockpit's intercom takes: 20 ms of 48 kHz mono 16-bit samples. */
function makeToneFrames(frameCount: number): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (let frame = 0; frame < frameCount; frame += 1) {
    const bytes = new Uint8Array(INTERCOM_FRAME_BYTES);
    const view = new DataView(bytes.buffer);
    for (let sample = 0; sample < INTERCOM_FRAME_SAMPLES; sample += 1) {
      const seconds = (frame * INTERCOM_FRAME_SAMPLES + sample) / INTERCOM_SAMPLE_RATE;
      view.setInt16(
        sample * 2,
        Math.round(TONE_PEAK * Math.sin(2 * Math.PI * TONE_HZ * seconds)),
        true,
      );
    }
    frames.push(bytes);
  }
  return frames;
}

/**
 * Whether a tone may begin when the listener has counted this many frames of the microphone: far
 * enough from the chirp before, and early enough for the frames that are read from the tone on to
 * end far enough before the next.
 */
function isBetweenChirps(frameCount: number): boolean {
  const frameOfThePeriod = frameCount % CHIRP_PERIOD_FRAMES;
  return (
    frameOfThePeriod >= FRAMES_FROM_A_CHIRP &&
    frameOfThePeriod + FRAMES_FROM_THE_TONE <= CHIRP_PERIOD_FRAMES - FRAMES_FROM_A_CHIRP
  );
}

/**
 * Says the tone on the cockpit's intercom, as a second client of it does, such as the cockpit's
 * page, and tells how many of the frames that the simulated robot's microphone gives from the tone
 * on are loud: the echo of the tone, which is as many as the tone, or none but the room's own
 * sounds, which are faint. The tone begins between two chirps of the microphone, once the client
 * has the speaker, and the frames are counted from there, so that what the handshake of the
 * intercom took changes nothing. The cockpit must have sent the whole tone to the robot, or none
 * loud would say nothing of the echo.
 */
async function countLoudFramesAfterATone(target: Cockpit): Promise<number> {
  const listener = await listenToTheRobot(target.url);
  try {
    const sentBefore = await target.fetchFramesSent();
    let first = 0;
    const waitBetweenChirps = async (): Promise<void> => {
      const isThere = (): boolean => isBetweenChirps(listener.countFrames());
      expect(
        await waitUntil(isThere, MICROPHONE_FRAMES_MS),
        'the microphone came between chirps',
      ).toBe(true);
      first = listener.countFrames();
    };
    await talkOnTheIntercom(target.url, makeToneFrames(TONE_FRAMES), {
      beforeTheFirstFrame: waitBetweenChirps,
    });
    const last = first + FRAMES_FROM_THE_TONE;
    const read = (): boolean => listener.countFrames() >= last;
    expect(await waitUntil(read, MICROPHONE_FRAMES_MS), 'the microphone went on').toBe(true);
    const sent = (await target.fetchFramesSent()) - sentBefore;
    expect(sent, 'the frames of the tone that the cockpit sent to the robot').toBe(TONE_FRAMES);
    return listener.countLoudFrames(first, last);
  } finally {
    listener.close();
  }
}

interface LogRecord {
  readonly event: string;
  readonly fields: LogFields;
}

/**
 * The body, for a session that the caller ends, whose logs go to logs. It reads the robot's mode and
 * posture as often as the body does by default, unless the test gives how often.
 */
function makeBody(options: {
  readonly url?: string;
  readonly session: AbortController;
  readonly render?: () => Promise<Synthesis>;
  readonly logs?: LogRecord[];
  readonly bodyCheckMs?: number;
}): RobotBody {
  const logs = options.logs ?? [];
  const log = (event: string, fields: LogFields = {}): void => {
    logs.push({ event, fields });
  };
  const url = options.url ?? cockpit.url;
  return makeNebiBody({
    url,
    signal: options.session.signal,
    bodyCheckMs: options.bodyCheckMs,
    logger: { info: log, warn: log, error: log },
    clock: SYSTEM_CLOCK,
    intercom: makeNebiIntercom({ url, signal: options.session.signal, clock: SYSTEM_CLOCK }),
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

/** A frame of the robot's microphone, and when it came. */
interface HeardFrame {
  readonly at: number;
  readonly rms: number;
}

/** Whether a frame of the microphone is louder than the room. */
function isLoud({ rms }: HeardFrame): boolean {
  return rms > LOUD_FRAME_RMS;
}

/**
 * A second client of the intercom, as a person at the cockpit's page: it starts the intercom too,
 * and hears the simulated robot's microphone, which plays back what the robot is sent.
 */
interface RobotListener {
  /** The share of the frames heard between the two times that are louder than the room. */
  loudShareBetween(from: number, to: number): number;
  /** How many frames of the microphone have come so far. */
  countFrames(): number;
  /**
   * How many of the frames numbered from fromIndex up to before toIndex are louder than the room.
   * The frames are numbered in the order that they came, from 0 for the first.
   */
  countLoudFrames(fromIndex: number, toIndex: number): number;
  close(): void;
}

async function listenToTheRobot(cockpitUrl: string = cockpit.url): Promise<RobotListener> {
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
      const loud = frames.filter(isLoud);
      return frames.length === 0 ? 0 : loud.length / frames.length;
    },
    countFrames: () => heard.length,
    countLoudFrames: (fromIndex, toIndex) => heard.slice(fromIndex, toIndex).filter(isLoud).length,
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
      const frameCount = countIntercomFrames(wav);
      const body = makeBody({ session, render: () => Promise.resolve({ ok: true, wav }) });
      // The room, before Beni speaks, for as long as the phrase lasts.
      const roomFrom = Date.now();
      await sleep(frameCount * INTERCOM_FRAME_MS);
      const sentBefore = await cockpit.fetchFramesSent();

      const startedAt = Date.now();
      const said = await body.say(THREE_SENTENCES);
      const endedAt = Date.now();
      await sleep(ECHO_DELAY_MS + 500);

      expect(said).toEqual({ ok: true, completed: true });
      expect((await cockpit.fetchFramesSent()) - sentBefore).toBe(frameCount);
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
      const frameCount = countIntercomFrames(wav);
      const body = makeBody({ session, render: () => Promise.resolve({ ok: true, wav }) });
      const sentBefore = await cockpit.fetchFramesSent();

      const said = body.say(THREE_SENTENCES);
      await sleep(1_000);
      expect(await body.cancelSpeech()).toEqual({ ok: true });

      expect(await said).toEqual({ ok: true, completed: false });
      const sent = (await cockpit.fetchFramesSent()) - sentBefore;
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

/** How long the test of a held color counts the frames that the cockpit sends the robot. */
const HELD_COLOR_COUNT_MS = 2_000;

/**
 * The frames of a held color in that time: 50 at 25 a second, give or take 10 for a busy machine,
 * where nebi's own rate of 5 a second gives 10.
 */
const HELD_COLOR_FRAMES = { least: 40, most: 60 } as const;

describe("Beni's LEDs, through nebi-cockpit's simulated robot", () => {
  it('has the cockpit send a color that Beni holds about 25 times a second', async () => {
    const session = new AbortController();
    try {
      const body = makeBody({ session });
      expect(await body.lightLeds('soft-white')).toEqual({ ok: true });

      const before = await cockpit.fetchEyeFramesSent();
      await sleep(HELD_COLOR_COUNT_MS);
      const sent = (await cockpit.fetchEyeFramesSent()) - before;

      expect(sent).toBeGreaterThanOrEqual(HELD_COLOR_FRAMES.least);
      expect(sent).toBeLessThanOrEqual(HELD_COLOR_FRAMES.most);
      expect(await body.releaseLeds()).toEqual({ ok: true });
    } finally {
      session.abort();
    }
  });

  it("shows each of Beni's colors and off, then hands the LEDs back to the robot", async () => {
    const session = new AbortController();
    try {
      const body = makeBody({ session });

      expect(await body.lightLeds('soft-white')).toEqual({ ok: true });
      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'color', rgbw: SOFT_WHITE_RGBW });
      expect(await body.lightLeds('blue')).toEqual({ ok: true });
      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'color', rgbw: [0, 60, 255, 0] });
      expect(await body.lightLeds('amber')).toEqual({ ok: true });
      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'color', rgbw: AMBER_RGBW });
      expect(await body.turnLedsOff()).toEqual({ ok: true });
      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'color', rgbw: [0, 0, 0, 0] });
      expect(await body.releaseLeds()).toEqual({ ok: true });
      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
    } finally {
      session.abort();
    }
  });

  it("leaves a standing robot's eyes to it, whatever Beni asks, and shows the newest change once the robot sits down", async () => {
    const session = new AbortController();
    try {
      const body = makeBody({ session });
      // Only this harness moves the robot, never beni-voice, and it sits the robot down again
      // whatever comes of the test.
      await cockpit.stand();

      for (const change of [
        () => body.lightLeds('soft-white'),
        () => body.lightLeds('blue'),
        () => body.lightLeds('amber'),
        () => body.turnLedsOff(),
      ]) {
        expect(await change()).toEqual({ ok: true });
        expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
      }

      await cockpit.sit();

      // The newest change, black, shows within a check of the posture.
      const isBlack = async (): Promise<boolean> => {
        const eyes = await cockpit.fetchEyes();
        return isRecord(eyes) && eyes.mode === 'color';
      };
      expect(await waitUntil(isBlack, POSTURE_SHOWN_MS, 100)).toBe(true);
      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'color', rgbw: [0, 0, 0, 0] });
      expect(await body.releaseLeds()).toEqual({ ok: true });
      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
    } finally {
      session.abort();
      await cockpit.sit();
    }
  });

  it('hands the eyes back while the robot is faulted and leaves them alone, then shows the last change', async () => {
    const session = new AbortController();
    const logs: LogRecord[] = [];
    try {
      const body = makeBody({ session, logs });
      expect(await body.lightLeds('blue')).toEqual({ ok: true });

      await withSimulatedAlert(SIMULATED_FATAL_ALERT, async () => {
        expect(await body.lightLeds('amber')).toEqual({ ok: true });
        expect(logs).toContainEqual({
          event: 'leds_skipped',
          fields: { leds: 'amber', mode: 'FAULT' },
        });
        // The blue that was on the eyes was handed back, as a fatal alert is a stop too.
        expect(logs).toContainEqual({
          event: 'leds_handed_back',
          fields: { leds: 'blue', mode: 'FAULT' },
        });
        expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });

        await postToTheCockpit('/api/system/hms/clear', SIMULATED_FATAL_ALERT);

        expect(await waitUntil(() => hasLogged(logs, 'leds_restored'), RESUME_SHOWN_MS, 100)).toBe(
          true,
        );
        expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'color', rgbw: AMBER_RGBW });
      });
    } finally {
      session.abort();
    }
  });

  it('hands the eyes back as soon as the robot is in emergency stop, so that its red light shows, and shows the soft white again once it is resumed', async ({
    annotate,
  }) => {
    const session = new AbortController();
    const logs: LogRecord[] = [];
    try {
      const body = makeBody({ session, logs });
      // Beni waits for "Hé Beni", with the soft white held on the eyes.
      expect(await body.lightLeds('soft-white')).toEqual({ ok: true });
      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'color', rgbw: SOFT_WHITE_RGBW });

      // The eyes are watched from the moment that the stop is pressed, every 10 ms, to time how
      // long the robot's red light waits for them.
      const pressedAt = performance.now();
      const handedBack = waitUntil(hasItsOwnEyes, STOP_SHOWN_MS, 10).then((isHandedBack) => ({
        isHandedBack,
        at: performance.now(),
      }));
      await cockpit.emergencyStop();
      const reportedAt = performance.now();

      const { isHandedBack, at: handedBackAt } = await handedBack;
      expect(isHandedBack).toBe(true);
      await annotate(
        `the eyes were handed back ${String(Math.round(handedBackAt - pressedAt))} ms after the ` +
          `stop was pressed, and the cockpit reported the stop ` +
          `${String(Math.round(reportedAt - pressedAt))} ms after it; ${describeLoad()}`,
      );
      expect(await waitUntil(() => hasLogged(logs, 'leds_handed_back'), STOP_SHOWN_MS, 10)).toBe(
        true,
      );
      expect(logs.filter(({ event }) => event === 'leds_handed_back')).toEqual([
        { event: 'leds_handed_back', fields: { leds: 'soft-white', mode: 'PAUSED' } },
      ]);
      // They stay the robot's own, as the robot is stopped, and beni-voice asks nothing meanwhile.
      await sleep(NOTHING_HAPPENS_MS);
      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
      expect(logs.filter(({ event }) => event === 'leds_handed_back')).toHaveLength(1);

      await cockpit.resume();

      expect(await waitUntil(() => showsTheColor(SOFT_WHITE_RGBW), RESUME_SHOWN_MS, 100)).toBe(
        true,
      );
      expect(await waitUntil(() => hasLogged(logs, 'leds_restored'), RESUME_SHOWN_MS, 100)).toBe(
        true,
      );
      expect(logs).toContainEqual({
        event: 'leds_restored',
        fields: { leds: 'soft-white', mode: 'READY' },
      });
    } finally {
      session.abort();
      await resumeTheSimulatedRobotIfPaused();
    }
  });

  it('asks nothing of the eyes while the robot is in emergency stop, and shows only the newest change once it is resumed', async () => {
    const session = new AbortController();
    const logs: LogRecord[] = [];
    try {
      const body = makeBody({ session, logs });
      expect(await body.lightLeds('soft-white')).toEqual({ ok: true });
      await cockpit.emergencyStop();
      expect(await waitUntil(hasItsOwnEyes, STOP_SHOWN_MS, 10)).toBe(true);

      expect(await body.lightLeds('blue')).toEqual({ ok: true });
      expect(await body.lightLeds('amber')).toEqual({ ok: true });
      await sleep(NOTHING_HAPPENS_MS);

      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
      expect(logs.filter(({ event }) => event === 'leds_skipped')).toEqual([
        { event: 'leds_skipped', fields: { leds: 'blue', mode: 'PAUSED' } },
        { event: 'leds_skipped', fields: { leds: 'amber', mode: 'PAUSED' } },
      ]);

      await cockpit.resume();

      expect(await waitUntil(() => showsTheColor(AMBER_RGBW), RESUME_SHOWN_MS, 100)).toBe(true);
      expect(await waitUntil(() => hasLogged(logs, 'leds_restored'), RESUME_SHOWN_MS, 100)).toBe(
        true,
      );
      expect(logs.filter(({ event }) => event === 'leds_restored')).toEqual([
        { event: 'leds_restored', fields: { leds: 'amber', mode: 'READY' } },
      ]);
    } finally {
      session.abort();
      await resumeTheSimulatedRobotIfPaused();
    }
  });

  it('hands the eyes back when a change of the eyes is the first to read that the robot is in emergency stop, and shows the change asked after the resume', async () => {
    const session = new AbortController();
    const logs: LogRecord[] = [];
    try {
      // No check of the body comes within the test: only a change of the eyes reads the robot.
      const body = makeBody({ session, logs, bodyCheckMs: NO_CHECK_MS });
      expect(await body.lightLeds('soft-white')).toEqual({ ok: true });
      await cockpit.emergencyStop();

      expect(await body.lightLeds('blue')).toEqual({ ok: true });

      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
      expect(logs).toContainEqual({
        event: 'leds_skipped',
        fields: { leds: 'blue', mode: 'PAUSED' },
      });
      expect(logs.filter(({ event }) => event === 'leds_handed_back')).toEqual([
        { event: 'leds_handed_back', fields: { leds: 'soft-white', mode: 'PAUSED' } },
      ]);

      await cockpit.resume();

      // The blue that waited is not made after a newer change, which the resumed robot shows at once.
      expect(await body.lightLeds('amber')).toEqual({ ok: true });
      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'color', rgbw: AMBER_RGBW });
    } finally {
      session.abort();
      await resumeTheSimulatedRobotIfPaused();
    }
  });

  it('hands the eyes back for good once the session was aborted, as a quit does, with black held on them', async () => {
    const session = new AbortController();
    try {
      const body = makeBody({ session });
      expect(await body.turnLedsOff()).toEqual({ ok: true });
      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'color', rgbw: [0, 0, 0, 0] });

      session.abort();

      expect(await body.releaseLedsForGood()).toEqual({ ok: true });
      expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
    } finally {
      session.abort();
    }
  });

  it('hands the eyes back for good while the robot is faulted, and never makes the color that waited for the resume', async () => {
    const session = new AbortController();
    const logs: LogRecord[] = [];
    try {
      const body = makeBody({ session, logs });
      expect(await body.lightLeds('blue')).toEqual({ ok: true });

      await withSimulatedAlert(SIMULATED_FATAL_ALERT, async () => {
        expect(await body.lightLeds('amber')).toEqual({ ok: true });
        expect(logs).toContainEqual({
          event: 'leds_skipped',
          fields: { leds: 'amber', mode: 'FAULT' },
        });
        // The blue was handed back as the fault was found, and the amber waits for the resume.
        expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });

        // The robot's own light is never hidden by the hand-back, which is made though it is faulted.
        expect(await body.releaseLedsForGood()).toEqual({ ok: true });
        expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });

        await postToTheCockpit('/api/system/hms/clear', SIMULATED_FATAL_ALERT);
        await sleep(NOTHING_HAPPENS_MS);

        expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
        expect(logs.filter(({ event }) => event === 'leds_restored')).toEqual([]);
      });
    } finally {
      session.abort();
    }
  });

  it('hands the eyes back for good when a quit cancels the session while the robot is faulted, before any reading has found the fault', async () => {
    const session = new AbortController();
    try {
      // No check of the body comes within the test, and no change of the eyes reads it: nothing has
      // found the fault when the quit comes, so the blue is on the eyes still, and only the
      // hand-back as beni-voice ends, which reads nothing, shows the robot's own light.
      const body = makeBody({ session, bodyCheckMs: NO_CHECK_MS });
      expect(await body.lightLeds('blue')).toEqual({ ok: true });

      await withSimulatedAlert(SIMULATED_FATAL_ALERT, async () => {
        expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'color', rgbw: [0, 60, 255, 0] });

        session.abort();

        expect(await body.releaseLedsForGood()).toEqual({ ok: true });
        expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'firmware' });
      });
    } finally {
      session.abort();
    }
  });

  it('shows them while the robot has only a warning, such as a low battery', async () => {
    const session = new AbortController();
    const logs: LogRecord[] = [];
    try {
      const body = makeBody({ session, logs });
      expect(await body.lightLeds('blue')).toEqual({ ok: true });

      await withSimulatedAlert(SIMULATED_WARNING, async () => {
        expect(await body.lightLeds('amber')).toEqual({ ok: true });

        expect(await cockpit.fetchEyes()).toMatchObject({ mode: 'color', rgbw: AMBER_RGBW });
        expect(logs.filter(({ event }) => event === 'leds_skipped')).toEqual([]);
      });
    } finally {
      session.abort();
    }
  });
});

/** Whether the simulated robot's eyes are the robot's own, which nebi-cockpit reports as the firmware's. */
async function hasItsOwnEyes(): Promise<boolean> {
  const eyes = await cockpit.fetchEyes();
  return isRecord(eyes) && eyes.mode === 'firmware';
}

/** Whether the simulated robot's eyes hold this color, in red, green, blue and white. */
async function showsTheColor(rgbw: readonly number[]): Promise<boolean> {
  const eyes = await cockpit.fetchEyes();
  return (
    isRecord(eyes) && eyes.mode === 'color' && JSON.stringify(eyes.rgbw) === JSON.stringify(rgbw)
  );
}

/**
 * Whether the body has logged this event. The body logs a change of the eyes once nebi-cockpit's
 * answer to it is back, and the simulated robot's eyes can show the change before that answer
 * reaches the body: nebi-lib's LedController changes them before it answers. So a test that reads
 * a line waits for the line itself, not for the eyes.
 */
function hasLogged(logs: readonly LogRecord[], event: string): boolean {
  return logs.some((record) => record.event === event);
}

/** Resumes the simulated robot if a test left it paused, so that the tests after it find it running. */
async function resumeTheSimulatedRobotIfPaused(): Promise<void> {
  if (await cockpit.fetchIsPaused()) {
    await cockpit.resume();
  }
}

/**
 * Runs the test while the simulated robot reports this alert, which it is told to raise first, and
 * clears the alert after, unless the test cleared it already, as the cockpit refuses to clear an
 * alert twice.
 */
async function withSimulatedAlert(alert: SimulatedAlert, run: () => Promise<void>): Promise<void> {
  await postToTheCockpit('/api/system/hms/inject_sim_fault', alert);
  try {
    const isRaised = async (): Promise<boolean> => (await fetchActiveAlerts()) > 0;
    expect(await waitUntil(isRaised, ALERT_RAISED_MS, 100)).toBe(true);
    await run();
  } finally {
    if ((await fetchActiveAlerts()) > 0) {
      await postToTheCockpit('/api/system/hms/clear', alert);
    }
  }
}

async function postToTheCockpit(
  path: string,
  payload: object,
  cockpitUrl: string = cockpit.url,
): Promise<void> {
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

/** How many HMS alerts the simulated robot reports. */
async function fetchActiveAlerts(): Promise<number> {
  const response = await fetch(`${cockpit.url}/api/status`);
  const status: unknown = await response.json();
  const telemetry = isRecord(status) ? status.telemetry : null;
  const alerts = isRecord(telemetry) ? telemetry.hms_alerts : null;
  return Array.isArray(alerts) ? alerts.length : 0;
}
