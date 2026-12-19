import { setTimeout as sleep } from 'node:timers/promises';

import { afterEach, describe, expect, it } from 'vitest';

import { encodeWav } from '../audio/wav.ts';
import type {
  BodySayResult,
  LogFields,
  Logger,
  RobotBody,
  Synthesis,
} from '../conversation/ports.ts';
import { FakeClock } from './fake-clock.ts';
import {
  closeFakeHttpServers,
  type FakeHttpServer,
  type FakeRoutes,
  type RecordedRequest,
  startFakeHttpServer,
} from './fake-http-server.ts';
import { FakeIntercom } from './fake-intercom.ts';
import { makeNebiBody } from './nebi-body.ts';

/** The sessions of the bodies that a test made, which end with it. */
const sessions: AbortController[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    session.abort();
  }
  await closeFakeHttpServers();
});

/** How often the body's mode is read while a skipped LED change waits, short for the tests. */
const RESUME_CHECK_MS = 20;

/** How long the robot's resume may take to show on its LEDs. */
const RESUME_SHOWN_MS = 1_000;

interface LogRecord {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly fields: LogFields;
}

/** A logger whose records go to logs. */
function makeLogger(logs: LogRecord[]): Logger {
  return {
    info: (event, fields = {}) => {
      logs.push({ level: 'info', event, fields });
    },
    warn: (event, fields = {}) => {
      logs.push({ level: 'warn', event, fields });
    },
    error: (event, fields = {}) => {
      logs.push({ level: 'error', event, fields });
    },
  };
}

/** nebi-cockpit's address, where nothing listens in the tests of Beni's voice. */
const COCKPIT_URL = 'http://127.0.0.1:8000';

/**
 * The body, whose logs go to logs, for a session that ends with the test unless it ends first. Its
 * LEDs go to the cockpit; it has no voice to speak with.
 */
function makeBody(
  cockpit: FakeHttpServer,
  logs: LogRecord[] = [],
  session = new AbortController(),
): RobotBody {
  sessions.push(session);
  const clock = new FakeClock();
  return makeNebiBody({
    url: cockpit.url,
    signal: session.signal,
    resumeCheckMs: RESUME_CHECK_MS,
    logger: makeLogger(logs),
    clock,
    connect: new FakeIntercom({ now: () => clock.now() }).connect,
    renderSpeech: () => Promise.resolve({ ok: false, error: 'no voice in this test' }),
  });
}

/** nebi-cockpit, whose status reports this telemetry, answering every LED route with a 2xx. */
function cockpitWith(telemetry: unknown): FakeRoutes {
  return {
    routes: {
      'GET /api/status': { status: 200, body: { connected: true, telemetry } },
      'POST /api/eyes/color': { status: 200, body: {} },
      'POST /api/eyes/release': { status: 200, body: {} },
    },
  };
}

/** Telemetry of a running robot, or one paused (locked) or faulted (an HMS alert). */
const READY = {};
const PAUSED = { is_locked: true };
const FAULT = { hms_alerts: [{ code: '0x1', severity: 'Error' }] };

function findLedRequests(cockpit: FakeHttpServer): RecordedRequest[] {
  return cockpit.requests.filter(({ route }) => route.startsWith('POST /api/eyes/'));
}

/** Waits until the condition holds, for at most this long, and says whether it held. */
async function waitUntil(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await sleep(20);
  }
  return condition();
}

describe('the robot body, through nebi-cockpit', () => {
  it.each([
    {
      leds: 'blue',
      run: (body: RobotBody) => body.lightLeds('blue'),
      request: {
        route: 'POST /api/eyes/color',
        body: { r: 0, g: 60, b: 255, w: 0, hold_sec: null },
      },
    },
    {
      leds: 'amber',
      run: (body: RobotBody) => body.lightLeds('amber'),
      request: {
        route: 'POST /api/eyes/color',
        body: { r: 255, g: 110, b: 0, w: 0, hold_sec: null },
      },
    },
    {
      leds: 'soft-white',
      run: (body: RobotBody) => body.lightLeds('soft-white'),
      request: {
        route: 'POST /api/eyes/color',
        body: { r: 64, g: 43, b: 17, w: 45, hold_sec: null },
      },
    },
    {
      leds: 'released',
      run: (body: RobotBody) => body.releaseLeds(),
      request: { route: 'POST /api/eyes/release', body: {} },
    },
    {
      leds: 'off',
      run: (body: RobotBody) => body.turnLedsOff(),
      request: { route: 'POST /api/eyes/color', body: { r: 0, g: 0, b: 0, w: 0, hold_sec: null } },
    },
  ])('sends the $leds LED change to its cockpit route', async ({ run, request }) => {
    const cockpit = await startFakeHttpServer(cockpitWith(READY));

    const result = await run(makeBody(cockpit));

    expect(result).toEqual({ ok: true });
    expect(findLedRequests(cockpit)).toEqual([request]);
  });

  it('reports the speech sway as off without a request, as nebi does not sway the body', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith(READY));
    const body = makeBody(cockpit);

    expect(await body.fetchSpeechSway()).toEqual({ ok: true, enabled: false });
    expect(await body.disableSpeechSway()).toEqual({ ok: true });
    expect(cockpit.requests).toEqual([]);
  });

  it.each([
    { mode: 'PAUSED', telemetry: PAUSED },
    { mode: 'FAULT', telemetry: FAULT },
  ])(
    'leaves the LEDs of a $mode robot alone, and logs the change skipped',
    async ({ mode, telemetry }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(telemetry));
      const logs: LogRecord[] = [];

      const result = await makeBody(cockpit, logs).lightLeds('blue');

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([]);
      expect(logs).toEqual([
        { level: 'info', event: 'leds_skipped', fields: { leds: 'blue', mode } },
      ]);
    },
  );

  it('leaves the LEDs alone when the robot telemetry cannot be read', async () => {
    const cockpit = await startFakeHttpServer({
      routes: { 'GET /api/status': { status: 200, body: { connected: false, telemetry: null } } },
    });

    const result = await makeBody(cockpit).lightLeds('amber');

    expect(result.ok).toBe(false);
    expect(findLedRequests(cockpit)).toEqual([]);
  });

  it('makes the last LED change skipped once the robot is resumed, logs it, then stops reading', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith(PAUSED));
    const logs: LogRecord[] = [];
    const body = makeBody(cockpit, logs);
    await body.lightLeds('blue');
    await body.turnLedsOff();

    cockpit.changeAnswer(cockpitWith(READY));

    expect(await waitUntil(() => findLedRequests(cockpit).length > 0, RESUME_SHOWN_MS)).toBe(true);
    const made = findLedRequests(cockpit);
    expect(made).toEqual([
      { route: 'POST /api/eyes/color', body: { r: 0, g: 0, b: 0, w: 0, hold_sec: null } },
    ]);
    expect(logs).toContainEqual({
      level: 'info',
      event: 'leds_restored',
      fields: { leds: 'off', mode: 'READY' },
    });
  });

  it("returns nebi-cockpit's reason when it refuses a command", async () => {
    const cockpit = await startFakeHttpServer({
      routes: {
        'GET /api/status': { status: 200, body: { connected: true, telemetry: READY } },
        'POST /api/eyes/color': { status: 409, body: { detail: 'robot is busy' } },
      },
    });

    const result = await makeBody(cockpit).lightLeds('blue');

    expect(result).toEqual({ ok: false, error: 'robot is busy' });
  });
});

/** Beni's audio, 48 kHz as the intercom takes it, so that its frames are its own samples. */
interface Speech {
  readonly wav: Uint8Array;
  readonly frames: readonly Uint8Array[];
}

/** Speech that lasts this many 20 ms frames, each frame's samples all at its number plus one. */
function makeSpeech(frameCount: number): Speech {
  const frames = Array.from({ length: frameCount }, (_, index) => {
    const frame = new Uint8Array(1_920);
    const view = new DataView(frame.buffer);
    for (let sample = 0; sample < 960; sample += 1) {
      view.setInt16(sample * 2, index + 1, true);
    }
    return frame;
  });
  const pcm = new Uint8Array(frameCount * 1_920);
  for (const [index, frame] of frames.entries()) {
    pcm.set(frame, index * 1_920);
  }
  return { wav: encodeWav(pcm, 48_000), frames };
}

interface VoiceBodyOptions {
  readonly clock: FakeClock;
  readonly intercom: FakeIntercom;
  /** What the voice chain renders for any text. */
  readonly render: () => Promise<Synthesis>;
  readonly logs?: LogRecord[];
  /** beni-voice's session, which ends with the test unless it ends first. */
  readonly session?: AbortController;
}

/** The body, which speaks through the fake intercom, for a session that ends with the test. */
function makeVoiceBody(options: VoiceBodyOptions): RobotBody {
  const session = options.session ?? new AbortController();
  sessions.push(session);
  return makeNebiBody({
    url: COCKPIT_URL,
    signal: session.signal,
    logger: makeLogger(options.logs ?? []),
    clock: options.clock,
    connect: options.intercom.connect,
    renderSpeech: options.render,
  });
}

describe("Beni's voice, through nebi-cockpit's intercom", () => {
  it('starts the intercom, talks, sends the audio and stops talking, then reports it all said', async () => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    const speech = makeSpeech(1);
    const body = makeVoiceBody({
      clock,
      intercom,
      render: () => Promise.resolve({ ok: true, wav: speech.wav }),
    });

    const said = body.say('Bonjour.');
    await clock.advance(100);

    expect(await said).toEqual({ ok: true, completed: true });
    expect(intercom.urls).toEqual(['ws://127.0.0.1:8000/ws/intercom']);
    expect(intercom.story).toEqual(['start', 'talk on', 'audio', 'talk off']);
    expect(intercom.audio).toEqual(speech.frames);
  });

  it('sends each frame 80 ms before it plays, and reports once the last one has played', async () => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    const speech = makeSpeech(10);
    const body = makeVoiceBody({
      clock,
      intercom,
      render: () => Promise.resolve({ ok: true, wav: speech.wav }),
    });
    let said: BodySayResult | null = null;
    void body.say('Bonjour.').then((result) => {
      said = result;
    });

    await clock.advance(199);
    expect(said).toBeNull();
    await clock.advance(1);

    expect(said).toEqual({ ok: true, completed: true });
    // The 10 frames play from 0 to 200 ms, the first at once, so the first 5 go at once.
    expect(timesOf(intercom, 'audio')).toEqual([0, 0, 0, 0, 0, 20, 40, 60, 80, 100]);
    expect(timesOf(intercom, 'talk off')).toEqual([200]);
  });

  it('stops the intercom and closes the connection 3 s after Beni has spoken', async () => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    const speech = makeSpeech(1);
    const body = makeVoiceBody({
      clock,
      intercom,
      render: () => Promise.resolve({ ok: true, wav: speech.wav }),
    });

    const said = body.say('Bonjour.');
    await clock.advance(20);
    await said;
    await clock.advance(2_999);
    expect(intercom.story).not.toContain('stop');
    await clock.advance(1);

    expect(timesOf(intercom, 'stop')).toEqual([3_020]);
    expect(intercom.openConnections).toBe(0);
  });

  it('keeps the intercom started for a phrase that comes within 3 s of the last', async () => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    const speech = makeSpeech(1);
    const body = makeVoiceBody({
      clock,
      intercom,
      render: () => Promise.resolve({ ok: true, wav: speech.wav }),
    });

    const first = body.say('Je regarde ton agenda.');
    await clock.advance(20);
    await first;
    await clock.advance(2_000);
    const second = body.say('Tu as une réunion à 15 h.');
    await clock.advance(20);

    expect(await second).toEqual({ ok: true, completed: true });
    expect(intercom.urls).toHaveLength(1);
    expect(intercom.story).toEqual([
      'start',
      'talk on',
      'audio',
      'talk off',
      'talk on',
      'audio',
      'talk off',
    ]);
  });

  it('stops sending at a cancel, stops talking at once, and reports the speech cut', async () => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    const speech = makeSpeech(10);
    const body = makeVoiceBody({
      clock,
      intercom,
      render: () => Promise.resolve({ ok: true, wav: speech.wav }),
    });

    const said = body.say('Bonjour.');
    await clock.advance(40);
    const cancelled = await body.cancelSpeech();
    await clock.advance(200);

    expect(cancelled).toEqual({ ok: true });
    expect(await said).toEqual({ ok: true, completed: false });
    // By 40 ms, the frames due by 120 ms have gone: the first 7.
    expect(intercom.audio).toHaveLength(7);
    expect(timesOf(intercom, 'talk off')).toEqual([40]);
  });

  it('cuts the speech under way for a newer one, which talks once the cut one has stopped', async () => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    const long = makeSpeech(10);
    const short = makeSpeech(1);
    const speeches = [long, short];
    const body = makeVoiceBody({
      clock,
      intercom,
      render: () => Promise.resolve({ ok: true, wav: speeches.shift()?.wav ?? short.wav }),
    });

    const first = body.say('Je regarde ton agenda, ta messagerie et le chat.');
    await clock.advance(40);
    const second = body.say('Bonjour.');
    await clock.advance(20);

    expect(await first).toEqual({ ok: true, completed: false });
    expect(await second).toEqual({ ok: true, completed: true });
    expect(intercom.story.filter((heard) => heard !== 'audio')).toEqual([
      'start',
      'talk on',
      'talk off',
      'talk on',
      'talk off',
    ]);
    expect(intercom.audio.at(-1)).toEqual(short.frames[0]);
  });

  it.each([
    {
      what: 'another cockpit client talks',
      refuse: (intercom: FakeIntercom) => {
        intercom.speakerHeldElsewhere = true;
      },
      error: 'Another cockpit tab is talking',
      story: ['start', 'talk on'],
    },
    {
      what: 'no robot is connected to the cockpit',
      refuse: (intercom: FakeIntercom) => {
        intercom.robotConnected = false;
      },
      error: 'Robot not connected',
      story: ['start', 'stop'],
    },
  ])("fails with nebi-cockpit's reason, sending no audio, when $what", async (refusal) => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    refusal.refuse(intercom);
    const body = makeVoiceBody({
      clock,
      intercom,
      render: () => Promise.resolve({ ok: true, wav: makeSpeech(1).wav }),
    });

    const said = body.say('Bonjour.');
    await clock.advance(20);

    expect(await said).toEqual({ ok: false, error: refusal.error });
    expect(intercom.story).toEqual(refusal.story);
  });

  it('connects again for the next phrase when the cockpit could not be reached', async () => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    intercom.refusesConnections = true;
    const body = makeVoiceBody({
      clock,
      intercom,
      render: () => Promise.resolve({ ok: true, wav: makeSpeech(1).wav }),
    });

    expect(await body.say('Bonjour.')).toEqual({ ok: false, error: 'connection refused' });
    intercom.refusesConnections = false;
    const said = body.say('Bonjour.');
    await clock.advance(20);

    expect(await said).toEqual({ ok: true, completed: true });
    expect(intercom.urls).toHaveLength(2);
  });

  it('reports the speech cut when the cockpit closes the intercom, and connects again after', async () => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    const body = makeVoiceBody({
      clock,
      intercom,
      render: () => Promise.resolve({ ok: true, wav: makeSpeech(10).wav }),
    });

    const cut = body.say('Bonjour.');
    await clock.advance(40);
    intercom.closeConnections();
    await clock.advance(200);
    const next = body.say('Bonjour.');
    await clock.advance(200);

    expect(await cut).toEqual({ ok: true, completed: false });
    expect(await next).toEqual({ ok: true, completed: true });
    expect(intercom.urls).toHaveLength(2);
    // The first 7 frames went before the close, then all 10 of the next phrase.
    expect(intercom.audio).toHaveLength(17);
  });

  it('checks the voice by starting the intercom, which it lets go 3 s later', async () => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    const body = makeVoiceBody({
      clock,
      intercom,
      render: () => Promise.resolve({ ok: true, wav: makeSpeech(1).wav }),
    });

    const checked = body.checkVoice();
    await clock.advance(0);
    expect(await checked).toEqual({ ok: true });
    await clock.advance(3_000);

    expect(intercom.story).toEqual(['start', 'stop']);
    expect(timesOf(intercom, 'stop')).toEqual([3_000]);
  });

  it.each([
    {
      what: 'no robot is connected to the cockpit',
      refuse: (intercom: FakeIntercom) => {
        intercom.robotConnected = false;
      },
      reason: 'Robot not connected',
    },
    {
      what: 'nothing listens at the cockpit',
      refuse: (intercom: FakeIntercom) => {
        intercom.refusesConnections = true;
      },
      reason: 'connection refused',
    },
  ])('says why the voice cannot play, and what to do, when $what', async (refusal) => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    refusal.refuse(intercom);
    const body = makeVoiceBody({
      clock,
      intercom,
      render: () => Promise.resolve({ ok: true, wav: makeSpeech(1).wav }),
    });

    expect(await body.checkVoice()).toEqual({
      ok: false,
      error:
        `nebi-cockpit's intercom at http://127.0.0.1:8000 did not start (${refusal.reason}). ` +
        "Start nebi-cockpit with scripts/robot-cockpit.sh start, connect the robot from the cockpit's " +
        'page, and after the robot was switched off, put it back on the Wi-Fi with nebi setup-wifi',
    });
  });

  it('stops the intercom at once when beni-voice closes', async () => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    const session = new AbortController();
    const body = makeVoiceBody({
      clock,
      intercom,
      session,
      render: () => Promise.resolve({ ok: true, wav: makeSpeech(1).wav }),
    });
    const said = body.say('Bonjour.');
    await clock.advance(20);
    await said;

    session.abort();
    await clock.advance(0);

    expect(timesOf(intercom, 'stop')).toEqual([20]);
    expect(intercom.openConnections).toBe(0);
  });

  it('fails when nebi-cockpit does not answer the start of the intercom within 2 s', async () => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    intercom.answersCommands = false;
    const body = makeVoiceBody({
      clock,
      intercom,
      render: () => Promise.resolve({ ok: true, wav: makeSpeech(1).wav }),
    });
    let said: BodySayResult | null = null;
    void body.say('Bonjour.').then((result) => {
      said = result;
    });

    await clock.advance(1_999);
    expect(said).toBeNull();
    await clock.advance(1);

    expect(said).toEqual({
      ok: false,
      error: "nebi-cockpit's intercom did not answer within 2 s",
    });
    expect(intercom.story).toEqual(['start', 'stop']);
  });

  it("drops the robot's microphone, which changes nothing and is never logged", async () => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });
    const logs: LogRecord[] = [];
    const body = makeVoiceBody({
      clock,
      intercom,
      logs,
      render: () => Promise.resolve({ ok: true, wav: makeSpeech(3).wav }),
    });

    const said = body.say('Bonjour.');
    await clock.advance(0);
    for (let frame = 0; frame < 3; frame += 1) {
      intercom.sendMicrophoneFrame(new Uint8Array(1_920).fill(frame + 1));
      await clock.advance(20);
    }

    expect(await said).toEqual({ ok: true, completed: true });
    expect(logs).toEqual([]);
  });

  it.each([
    {
      what: 'no voice of the chain could speak',
      render: () =>
        Promise.resolve<Synthesis>({ ok: false, error: 'no voice of the chain could speak' }),
      error: 'no voice of the chain could speak',
    },
    {
      what: 'the voice gave no WAV',
      render: () => Promise.resolve<Synthesis>({ ok: true, wav: new Uint8Array([1, 2, 3]) }),
      error: 'the audio is no 16-bit mono WAV',
    },
  ])('fails, without starting the intercom, when $what', async ({ render, error }) => {
    const clock = new FakeClock();
    const intercom = new FakeIntercom({ now: () => clock.now() });

    const said = await makeVoiceBody({ clock, intercom, render }).say('Bonjour.');

    expect(said).toEqual({ ok: false, error });
    expect(intercom.urls).toEqual([]);
  });
});

/** When the fake cockpit heard each of what it heard as this, in milliseconds of the fake clock. */
function timesOf(intercom: FakeIntercom, heard: string): number[] {
  return intercom.heard.flatMap((message) =>
    (message.kind === 'audio' ? 'audio' : message.command) === heard ? [message.at] : [],
  );
}
