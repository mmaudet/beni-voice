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
import type { SpeechMeter } from '../measuring/meters.ts';
import { FakeIntercom } from './fake-intercom.ts';
import { makeNebiBody, makeNebiBodyWithMeter } from './nebi-body.ts';
import { makeNebiIntercom } from './nebi-intercom.ts';
import { waitUntil } from './wait-until.ts';

/** The sessions of the bodies that a test made, which end with it. */
const sessions: AbortController[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    session.abort();
  }
  await closeFakeHttpServers();
});

/**
 * How often the body's mode is read while a skipped LED change waits, or the soft white follows the
 * robot's posture, short for the tests.
 */
const BODY_CHECK_MS = 20;

/** How long the robot's resume may take to show on its LEDs. */
const RESUME_SHOWN_MS = 1_000;

/** How long a change of the robot's posture may take to show on its eyes, which a check finds. */
const POSTURE_SHOWN_MS = 1_000;

/**
 * How long it may take with the checks that the body makes by default, every half second: the half
 * second, then as long again for the two requests that the check makes and for a busy machine.
 */
const POSTURE_SHOWN_BY_DEFAULT_MS = 1_000;

/** How long a test waits to see that the body does nothing: ten checks, one of which would act. */
const NOTHING_HAPPENS_MS = 10 * BODY_CHECK_MS;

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
 * LEDs go to the cockpit; it has no voice to speak with. It reads the robot's mode and posture as
 * often as BODY_CHECK_MS, or, given null, as often as it does by default.
 */
function makeBody(
  cockpit: FakeHttpServer,
  logs: LogRecord[] = [],
  session = new AbortController(),
  bodyCheckMs: number | null = BODY_CHECK_MS,
): RobotBody {
  sessions.push(session);
  const clock = new FakeClock();
  return makeNebiBody({
    url: cockpit.url,
    signal: session.signal,
    bodyCheckMs: bodyCheckMs ?? undefined,
    logger: makeLogger(logs),
    clock,
    intercom: makeNebiIntercom({
      url: cockpit.url,
      signal: session.signal,
      clock,
      connect: new FakeIntercom({ now: () => clock.now() }).connect,
    }),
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

/** nebi-cockpit, which refuses to give the robot's status, as while it is not connected to it. */
function cockpitRefusingItsStatus(): FakeRoutes {
  return {
    routes: {
      ...cockpitWith({}).routes,
      'GET /api/status': { status: 503, body: { detail: 'robot not connected' } },
    },
  };
}

/** A fatal HMS alert, a motor fault in nebi's fault table, and a warning, a battery under 10 %. */
const FATAL_ALERT = { code: '0xF0030201', severity: 'Fatal' };
const WARNING_ALERT = { code: '0xF0010006', severity: 'Warning' };

/** Telemetry of a running robot, or one paused (an emergency stop) or faulted (a fatal HMS alert). */
const READY = {};
const PAUSED = { is_locked: false, is_paused: true };
const FAULT = { hms_alerts: [FATAL_ALERT] };

/** The request that lights the LEDs blue, held at 25 frames a second. */
const BLUE_REQUEST = {
  route: 'POST /api/eyes/color',
  body: { r: 0, g: 60, b: 255, w: 0, hold_sec: null, refresh_hz: 25 },
};

/** The request that lights the LEDs the soft white of waiting for "Hé Beni", held at 25 frames a second. */
const SOFT_WHITE_REQUEST = {
  route: 'POST /api/eyes/color',
  body: { r: 64, g: 43, b: 17, w: 45, hold_sec: null, refresh_hz: 25 },
};

/** The request that hands the LEDs back to the robot's own eyes. */
const RELEASE_REQUEST = { route: 'POST /api/eyes/release', body: {} };

/** The request that turns the LEDs off. */
const OFF_REQUEST = {
  route: 'POST /api/eyes/color',
  body: { r: 0, g: 0, b: 0, w: 0, hold_sec: null },
};

/**
 * Telemetry of a robot in a posture, as nebi names it: FOLDED when it sits, BALANCING when it
 * stands, MOTOR_RESET and JOINT_POS_CTRL on the way up, FOLDING, a name that nebi keeps for its
 * simulator, which goes from BALANCING to FOLDED at once at the commit that robot/ takes, STATE_n
 * for a firmware state that nebi does not map yet, such as the real robot's on the way down, and
 * UNKNOWN until the robot's first report.
 */
function inPosture(postureName: string): { readonly posture_name: string } {
  return { posture_name: postureName };
}

function findLedRequests(cockpit: FakeHttpServer): RecordedRequest[] {
  return cockpit.requests.filter(({ route }) => route.startsWith('POST /api/eyes/'));
}

describe('the robot body, through nebi-cockpit', () => {
  it.each([
    {
      leds: 'blue',
      run: (body: RobotBody) => body.lightLeds('blue'),
      request: BLUE_REQUEST,
    },
    {
      leds: 'amber',
      run: (body: RobotBody) => body.lightLeds('amber'),
      request: {
        route: 'POST /api/eyes/color',
        body: { r: 255, g: 110, b: 0, w: 0, hold_sec: null, refresh_hz: 25 },
      },
    },
    {
      leds: 'soft-white',
      run: (body: RobotBody) => body.lightLeds('soft-white'),
      request: {
        route: 'POST /api/eyes/color',
        body: { r: 64, g: 43, b: 17, w: 45, hold_sec: null, refresh_hz: 25 },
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

  it.each([
    { mode: 'PAUSED', telemetry: PAUSED },
    { mode: 'PAUSED', telemetry: { is_locked: true, is_paused: true } },
    { mode: 'FAULT', telemetry: FAULT },
    { mode: 'FAULT', telemetry: { hms_alerts: [WARNING_ALERT, FATAL_ALERT] } },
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

  it.each([
    { alert: 'an Info alert', hmsAlert: { code: '0xF0030401', severity: 'Info' } },
    { alert: 'a Warning alert', hmsAlert: WARNING_ALERT },
    { alert: 'an Error alert', hmsAlert: { code: '0xF0010004', severity: 'Error' } },
    { alert: 'an alert of no severity', hmsAlert: { code: '0x00000006' } },
  ])(
    'lights the LEDs of a robot that has $alert, as only a fatal alert stops them',
    async ({ hmsAlert }) => {
      const cockpit = await startFakeHttpServer(cockpitWith({ hms_alerts: [hmsAlert] }));
      const logs: LogRecord[] = [];

      const result = await makeBody(cockpit, logs).lightLeds('blue');

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([BLUE_REQUEST]);
      expect(logs).toEqual([]);
    },
  );

  it.each([
    { nebi: 'a nebi that reports no pause', telemetry: { is_locked: true } },
    { nebi: 'a nebi that reports pauses', telemetry: { is_locked: true, is_paused: false } },
  ])(
    'lights the LEDs of a seated robot, which is_locked tells, with $nebi',
    async ({ telemetry }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(telemetry));
      const logs: LogRecord[] = [];

      const result = await makeBody(cockpit, logs).lightLeds('blue');

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([BLUE_REQUEST]);
      expect(logs).toEqual([]);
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

  it("pauses the robot's own voice wake-up, then resumes it, through nebi-cockpit", async () => {
    const cockpit = await startFakeHttpServer({
      routes: { 'POST /api/audio/voice_wakeup': { status: 200, body: { ok: true, seq: 7 } } },
    });
    const body = makeBody(cockpit);

    const paused = await body.pauseOwnWakeUp();
    const resumed = await body.resumeOwnWakeUp();

    expect([paused, resumed]).toEqual([{ ok: true }, { ok: true }]);
    expect(cockpit.requests).toEqual([
      { route: 'POST /api/audio/voice_wakeup', body: { enabled: false } },
      { route: 'POST /api/audio/voice_wakeup', body: { enabled: true } },
    ]);
  });

  it("returns nebi-cockpit's reason when it refuses to pause the robot's own voice wake-up", async () => {
    const cockpit = await startFakeHttpServer({
      routes: {
        'POST /api/audio/voice_wakeup': { status: 503, body: { detail: 'robot not connected' } },
      },
    });

    const paused = await makeBody(cockpit).pauseOwnWakeUp();

    expect(paused).toEqual({ ok: false, error: 'robot not connected' });
  });
});

describe('the soft white of waiting for "Hé Beni", seated and standing', () => {
  it.each([
    { posture: 'BALANCING' },
    { posture: 'MOTOR_RESET' },
    { posture: 'JOINT_POS_CTRL' },
    { posture: 'FOLDING' },
    { posture: 'STATE_4' },
    { posture: 'UNKNOWN' },
  ])(
    'hands the eyes back to the robot, instead of lighting them, while it stands in $posture',
    async ({ posture }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture(posture)));

      const result = await makeBody(cockpit).lightLeds('soft-white');

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);
    },
  );

  it.each([
    { telemetry: inPosture('FOLDED'), posture: 'FOLDED' },
    { telemetry: READY, posture: 'no posture' },
    { telemetry: { posture_name: null }, posture: 'a null posture' },
    { telemetry: { posture_name: 3 }, posture: 'a posture that is no name' },
  ])('lights the soft white while the robot sits, with $posture', async ({ telemetry }) => {
    const cockpit = await startFakeHttpServer(cockpitWith(telemetry));

    const result = await makeBody(cockpit).lightLeds('soft-white');

    expect(result).toEqual({ ok: true });
    expect(findLedRequests(cockpit)).toEqual([SOFT_WHITE_REQUEST]);
  });

  it.each([
    { why: 'it has no telemetry of the robot', answer: cockpitWith(null) },
    { why: 'it refuses to give its status', answer: cockpitRefusingItsStatus() },
  ])(
    'lights the soft white, as for a robot that sits, when the status cannot be read, as $why',
    async ({ answer }) => {
      const cockpit = await startFakeHttpServer(answer);

      const result = await makeBody(cockpit).lightLeds('soft-white');

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([SOFT_WHITE_REQUEST]);
    },
  );

  it('hands the eyes back to the robot once the status can be read again and the robot stands', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith(null));
    await makeBody(cockpit).lightLeds('soft-white');

    cockpit.changeAnswer(cockpitWith(inPosture('BALANCING')));

    expect(await waitUntil(() => findLedRequests(cockpit).length > 1, POSTURE_SHOWN_MS)).toBe(true);
    expect(findLedRequests(cockpit)).toEqual([SOFT_WHITE_REQUEST, RELEASE_REQUEST]);
  });

  it('leaves the eyes alone, and fails, when the status cannot be read after the robot was found stopped, then lets the posture decide', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));
    const body = makeBody(cockpit);
    await body.lightLeds('soft-white');

    cockpit.changeAnswer(cockpitWith(null));
    const result = await body.lightLeds('soft-white');
    await sleep(NOTHING_HAPPENS_MS);

    expect(result.ok).toBe(false);
    expect(findLedRequests(cockpit)).toEqual([]);

    cockpit.changeAnswer(cockpitWith(inPosture('BALANCING')));

    expect(await waitUntil(() => findLedRequests(cockpit).length > 0, RESUME_SHOWN_MS)).toBe(true);
    expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);
  });

  it.each([
    {
      leds: 'blue',
      run: (body: RobotBody) => body.lightLeds('blue'),
      request: BLUE_REQUEST,
    },
    {
      leds: 'amber',
      run: (body: RobotBody) => body.lightLeds('amber'),
      request: {
        route: 'POST /api/eyes/color',
        body: { r: 255, g: 110, b: 0, w: 0, hold_sec: null, refresh_hz: 25 },
      },
    },
    {
      leds: 'released',
      run: (body: RobotBody) => body.releaseLeds(),
      request: RELEASE_REQUEST,
    },
    {
      leds: 'off',
      run: (body: RobotBody) => body.turnLedsOff(),
      request: OFF_REQUEST,
    },
  ])('makes the $leds change as it is asked while the robot stands', async ({ run, request }) => {
    const cockpit = await startFakeHttpServer(cockpitWith(inPosture('BALANCING')));

    const result = await run(makeBody(cockpit));

    expect(result).toEqual({ ok: true });
    expect(findLedRequests(cockpit)).toEqual([request]);
  });

  it.each([
    {
      what: 'stands up',
      before: 'FOLDED',
      after: 'BALANCING',
      requests: [SOFT_WHITE_REQUEST, RELEASE_REQUEST],
    },
    {
      what: 'sits down',
      before: 'BALANCING',
      after: 'FOLDED',
      requests: [RELEASE_REQUEST, SOFT_WHITE_REQUEST],
    },
  ])(
    'switches the eyes within a check of the posture once the robot $what, while the soft white is the newest change',
    async ({ before, after, requests }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture(before)));
      await makeBody(cockpit).lightLeds('soft-white');

      cockpit.changeAnswer(cockpitWith(inPosture(after)));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, POSTURE_SHOWN_MS)).toBe(
        true,
      );
      expect(findLedRequests(cockpit)).toEqual(requests);
    },
  );

  it('switches the eyes within about half a second of the posture with the checks that the body makes by default', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
    await makeBody(cockpit, [], new AbortController(), null).lightLeds('soft-white');

    cockpit.changeAnswer(cockpitWith(inPosture('BALANCING')));

    expect(
      await waitUntil(() => findLedRequests(cockpit).length > 1, POSTURE_SHOWN_BY_DEFAULT_MS),
    ).toBe(true);
    expect(findLedRequests(cockpit)).toEqual([SOFT_WHITE_REQUEST, RELEASE_REQUEST]);
  });

  it.each([
    { before: 'FOLDED', after: 'BALANCING', first: SOFT_WHITE_REQUEST, then: RELEASE_REQUEST },
    { before: 'BALANCING', after: 'FOLDED', first: RELEASE_REQUEST, then: SOFT_WHITE_REQUEST },
  ])(
    'keeps the eyes as they are while the status cannot be read, $before then $after, and follows the posture again once it can',
    async ({ before, after, first, then }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture(before)));
      await makeBody(cockpit).lightLeds('soft-white');

      cockpit.changeAnswer(cockpitWith(null));
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(cockpit)).toEqual([first]);

      cockpit.changeAnswer(cockpitWith(inPosture(after)));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, POSTURE_SHOWN_MS)).toBe(
        true,
      );
      expect(findLedRequests(cockpit)).toEqual([first, then]);
    },
  );

  it.each([
    { newer: 'blue', run: (body: RobotBody) => body.lightLeds('blue'), request: BLUE_REQUEST },
    { newer: 'released', run: (body: RobotBody) => body.releaseLeds(), request: RELEASE_REQUEST },
    { newer: 'off', run: (body: RobotBody) => body.turnLedsOff(), request: OFF_REQUEST },
  ])(
    'leaves the eyes as the $newer change made them, whatever the posture becomes',
    async ({ run, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      const body = makeBody(cockpit);
      await body.lightLeds('soft-white');
      await run(body);

      cockpit.changeAnswer(cockpitWith(inPosture('BALANCING')));
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(cockpit)).toEqual([SOFT_WHITE_REQUEST, request]);
    },
  );

  it.each([
    { mode: 'PAUSED', stopped: PAUSED, posture: 'FOLDED' },
    { mode: 'PAUSED', stopped: PAUSED, posture: 'BALANCING' },
    { mode: 'FAULT', stopped: FAULT, posture: 'FOLDED' },
    { mode: 'FAULT', stopped: FAULT, posture: 'BALANCING' },
  ])(
    'leaves the eyes of a $mode robot alone in $posture, and logs the soft white skipped',
    async ({ mode, stopped, posture }) => {
      const cockpit = await startFakeHttpServer(cockpitWith({ ...stopped, ...inPosture(posture) }));
      const logs: LogRecord[] = [];

      const result = await makeBody(cockpit, logs).lightLeds('soft-white');

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([]);
      expect(logs).toEqual([
        { level: 'info', event: 'leds_skipped', fields: { leds: 'soft-white', mode } },
      ]);
    },
  );

  it.each([
    { stopped: PAUSED, before: 'FOLDED', after: 'FOLDED', request: SOFT_WHITE_REQUEST },
    { stopped: PAUSED, before: 'BALANCING', after: 'BALANCING', request: RELEASE_REQUEST },
    { stopped: PAUSED, before: 'FOLDED', after: 'BALANCING', request: RELEASE_REQUEST },
    { stopped: FAULT, before: 'BALANCING', after: 'FOLDED', request: SOFT_WHITE_REQUEST },
  ])(
    'lets the posture decide the eyes once the robot runs again, $before then $after',
    async ({ stopped, before, after, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith({ ...stopped, ...inPosture(before) }));
      const logs: LogRecord[] = [];
      await makeBody(cockpit, logs).lightLeds('soft-white');

      cockpit.changeAnswer(cockpitWith(inPosture(after)));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 0, RESUME_SHOWN_MS)).toBe(
        true,
      );
      expect(findLedRequests(cockpit)).toEqual([request]);
      expect(logs).toContainEqual({
        level: 'info',
        event: 'leds_restored',
        fields: { leds: 'soft-white', mode: 'READY' },
      });
    },
  );

  it('goes on following the posture once the soft white is made after the robot ran again', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));
    await makeBody(cockpit).lightLeds('soft-white');
    cockpit.changeAnswer(cockpitWith(inPosture('FOLDED')));
    expect(await waitUntil(() => findLedRequests(cockpit).length > 0, RESUME_SHOWN_MS)).toBe(true);

    cockpit.changeAnswer(cockpitWith(inPosture('BALANCING')));

    expect(await waitUntil(() => findLedRequests(cockpit).length > 1, POSTURE_SHOWN_MS)).toBe(true);
    expect(findLedRequests(cockpit)).toEqual([SOFT_WHITE_REQUEST, RELEASE_REQUEST]);
  });

  it.each([
    { mode: 'PAUSED', stopped: PAUSED },
    { mode: 'FAULT', stopped: FAULT },
  ])(
    'leaves the eyes alone while the robot is $mode, whatever its posture becomes, then lets the posture decide',
    async ({ stopped }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      await makeBody(cockpit).lightLeds('soft-white');

      cockpit.changeAnswer(cockpitWith({ ...stopped, ...inPosture('BALANCING') }));
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(cockpit)).toEqual([SOFT_WHITE_REQUEST]);

      cockpit.changeAnswer(cockpitWith(inPosture('BALANCING')));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, RESUME_SHOWN_MS)).toBe(
        true,
      );
      expect(findLedRequests(cockpit)).toEqual([SOFT_WHITE_REQUEST, RELEASE_REQUEST]);
    },
  );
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

/** A test of Beni's voice: a fake clock, a fake cockpit's intercom, and the body that uses them. */
interface VoiceTest {
  readonly clock: FakeClock;
  /** The fake cockpit, which the body connects to at its first need of the intercom. */
  readonly intercom: FakeIntercom;
  readonly body: RobotBody;
  /** What the command that measures reads of the same body's speech. */
  readonly meter: SpeechMeter;
}

interface VoiceTestOptions {
  /** What the voice chain renders for any text; 20 ms of audio if unset. */
  readonly speech?: Speech;
  /** How the voice chain renders a text, in place of speech. */
  readonly render?: () => Promise<Synthesis>;
  readonly logs?: LogRecord[];
  /** beni-voice's session, which ends with the test unless it ends first. */
  readonly session?: AbortController;
  /** The cockpit's HTTP API, for the LEDs; COCKPIT_URL, where nothing listens, if unset. */
  readonly url?: string;
}

/** The body, which speaks through a fake intercom on a fake clock, for a session of the test. */
function startVoiceTest(options: VoiceTestOptions = {}): VoiceTest {
  const clock = new FakeClock();
  const intercom = new FakeIntercom({ now: () => clock.now() });
  const session = options.session ?? new AbortController();
  sessions.push(session);
  const { wav } = options.speech ?? makeSpeech(1);
  const url = options.url ?? COCKPIT_URL;
  const { body, speech: meter } = makeNebiBodyWithMeter({
    url,
    signal: session.signal,
    logger: makeLogger(options.logs ?? []),
    clock,
    intercom: makeNebiIntercom({ url, signal: session.signal, clock, connect: intercom.connect }),
    renderSpeech: options.render ?? (() => Promise.resolve({ ok: true, wav })),
  });
  return { clock, intercom, body, meter };
}

describe("Beni's voice, through nebi-cockpit's intercom", () => {
  it('starts the intercom, talks, sends the audio and stops talking, then reports it all said', async () => {
    const speech = makeSpeech(1);
    const { clock, intercom, body } = startVoiceTest({ speech });

    const said = body.say('Bonjour.');
    await clock.advance(100);

    expect(await said).toEqual({ ok: true, completed: true });
    expect(intercom.urls).toEqual(['ws://127.0.0.1:8000/ws/intercom']);
    expect(intercom.story).toEqual(['start', 'talk on', 'audio', 'talk off']);
    expect(intercom.audio).toEqual(speech.frames);
  });

  it('reads the take of the speech, beside how it went, for the command that measures, which speaks as the body does', async () => {
    const speech = makeSpeech(5);
    const { clock, intercom, meter } = startVoiceTest({ speech });
    intercom.holdsAnswerToTalk = true;

    const saying = meter.say('Bonjour.');
    await clock.advance(70);
    intercom.answerHeldTalks();
    await clock.advance(1_000);

    expect(await saying).toEqual({ said: { ok: true, completed: true }, takeMs: 70 });
    expect(intercom.story).toEqual([
      'start',
      'talk on',
      ...speech.frames.map(() => 'audio'),
      'talk off',
    ]);
    expect(intercom.audio).toEqual(speech.frames);
  });

  it('reads the take of the speech that it is said again, as each request to talk has its own', async () => {
    const { clock, intercom, meter } = startVoiceTest();
    intercom.holdsAnswerToTalk = true;

    const first = meter.say('Bonjour.');
    await clock.advance(30);
    intercom.answerHeldTalks();
    await clock.advance(1_000);
    const second = meter.say('Bonjour.');
    await clock.advance(90);
    intercom.answerHeldTalks();
    await clock.advance(1_000);

    expect((await first).takeMs).toBe(30);
    expect((await second).takeMs).toBe(90);
  });

  it('tells the command that measures that Beni is talking as the cockpit reports it, before the audio goes', async () => {
    const { clock, intercom, meter } = startVoiceTest({ speech: makeSpeech(5) });
    intercom.holdsAnswerToTalk = true;
    const storiesWhenTold: string[][] = [];

    const saying = meter.say('Bonjour.', () => {
      storiesWhenTold.push([...intercom.story]);
    });
    await clock.advance(70);
    const toldBeforeTheReport = [...storiesWhenTold];
    intercom.answerHeldTalks();
    await clock.advance(1_000);
    await saying;

    expect(toldBeforeTheReport).toEqual([]);
    expect(storiesWhenTold).toEqual([['start', 'talk on']]);
  });

  it('tells it of no talking when the robot does not take the speaker', async () => {
    const { clock, intercom, meter } = startVoiceTest();
    intercom.speakerHeldElsewhere = true;
    let told = 0;

    const saying = meter.say('Bonjour.', () => {
      told += 1;
    });
    await clock.advance(1_000);
    await saying;

    expect(told).toBe(0);
  });

  it('reads no take when the voice chain has no audio to say, as the robot is not asked to talk', async () => {
    const { clock, intercom, meter } = startVoiceTest({
      render: () => Promise.resolve({ ok: false, error: 'no voice of the chain could speak' }),
    });

    const saying = meter.say('Bonjour.');
    await clock.advance(1_000);

    expect(await saying).toEqual({
      said: { ok: false, error: 'no voice of the chain could speak' },
      takeMs: null,
    });
    expect(intercom.story).toEqual([]);
  });

  it('reads no take when the robot does not take the speaker, as when another client of the cockpit talks', async () => {
    const { clock, intercom, meter } = startVoiceTest();
    intercom.speakerHeldElsewhere = true;

    const saying = meter.say('Bonjour.');
    await clock.advance(1_000);

    expect(await saying).toEqual({
      said: { ok: false, error: 'Another cockpit tab is talking' },
      takeMs: null,
    });
  });

  it('reads the take of a speech that the body cancels as it plays, which says that it was cut', async () => {
    const { clock, intercom, body, meter } = startVoiceTest({ speech: makeSpeech(50) });

    const saying = meter.say('Bonjour.');
    await clock.advance(40);
    await body.cancelSpeech();
    await clock.advance(1_000);

    expect(await saying).toEqual({ said: { ok: true, completed: false }, takeMs: 0 });
    expect(intercom.story).toContain('talk off');
  });

  it('sends each frame 80 ms before it plays, and reports once the last one has played', async () => {
    const { clock, intercom, body } = startVoiceTest({ speech: makeSpeech(10) });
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
    const { clock, intercom, body } = startVoiceTest();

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
    const { clock, intercom, body } = startVoiceTest();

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
    const { clock, intercom, body } = startVoiceTest({ speech: makeSpeech(10) });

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
    const long = makeSpeech(10);
    const short = makeSpeech(1);
    const speeches = [long, short];
    const { clock, intercom, body } = startVoiceTest({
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
    const { clock, intercom, body } = startVoiceTest();
    refusal.refuse(intercom);

    const said = body.say('Bonjour.');
    await clock.advance(20);

    expect(await said).toEqual({ ok: false, error: refusal.error });
    expect(intercom.story).toEqual(refusal.story);
  });

  it('fails, and stops the intercom, when the robot refuses to start it', async () => {
    const { clock, intercom, body } = startVoiceTest();
    intercom.robotRefusesIntercomWith = 3;

    const said = body.say('Bonjour.');
    await clock.advance(20);

    expect(await said).toEqual({ ok: false, error: 'Robot refused intercom (ret_code=3)' });
    expect(intercom.story).toEqual(['start', 'stop']);
  });

  it('connects again for the next phrase when the cockpit could not be reached', async () => {
    const { clock, intercom, body } = startVoiceTest();
    intercom.refusesConnections = true;

    expect(await body.say('Bonjour.')).toEqual({ ok: false, error: 'connection refused' });
    intercom.refusesConnections = false;
    const said = body.say('Bonjour.');
    await clock.advance(20);

    expect(await said).toEqual({ ok: true, completed: true });
    expect(intercom.urls).toHaveLength(2);
  });

  it('reports the speech cut when the cockpit closes the intercom, and connects again after', async () => {
    const { clock, intercom, body } = startVoiceTest({ speech: makeSpeech(10) });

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

  it('gets ready at startup: turns the LEDs off, then starts the intercom, let go 3 s later', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith(READY));
    const { clock, intercom, body } = startVoiceTest({ url: cockpit.url });

    const prepared = body.prepare();
    await clock.advance(0);
    expect(await prepared).toEqual({ ok: true });
    await clock.advance(3_000);

    expect(findLedRequests(cockpit)).toEqual([
      { route: 'POST /api/eyes/color', body: { r: 0, g: 0, b: 0, w: 0, hold_sec: null } },
    ]);
    expect(intercom.story).toEqual(['start', 'stop']);
    expect(timesOf(intercom, 'stop')).toEqual([3_000]);
  });

  it('is not ready when its LEDs cannot be turned off, which says what to do', async () => {
    const cockpit = await startFakeHttpServer({
      routes: { 'GET /api/status': { status: 503, body: {} } },
    });
    const { intercom, body } = startVoiceTest({ url: cockpit.url });

    expect(await body.prepare()).toEqual({
      ok: false,
      error:
        'The robot is not ready, as its LEDs could not be turned off: the body mode could not ' +
        `be read: HTTP 503. ${WHAT_TO_DO}`,
    });
    expect(intercom.urls).toEqual([]);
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
      what: 'nothing listens on its intercom',
      refuse: (intercom: FakeIntercom) => {
        intercom.refusesConnections = true;
      },
      reason: 'connection refused',
    },
  ])(
    'cannot speak when the intercom does not start as $what, which says what to do',
    async (refusal) => {
      const cockpit = await startFakeHttpServer(cockpitWith(READY));
      const { intercom, body } = startVoiceTest({ url: cockpit.url });
      refusal.refuse(intercom);

      expect(await body.prepare()).toEqual({
        ok: false,
        error:
          "The robot cannot speak, as nebi-cockpit's intercom did not start: " +
          `${refusal.reason}. ${WHAT_TO_DO}`,
      });
    },
  );

  it('stops the intercom at once when beni-voice closes', async () => {
    const session = new AbortController();
    const { clock, intercom, body } = startVoiceTest({ session });
    const said = body.say('Bonjour.');
    await clock.advance(20);
    await said;

    session.abort();
    await clock.advance(0);

    expect(timesOf(intercom, 'stop')).toEqual([20]);
    expect(intercom.openConnections).toBe(0);
  });

  it('fails when nebi-cockpit does not answer the start of the intercom within 5 s', async () => {
    const { clock, intercom, body } = startVoiceTest();
    intercom.answersCommands = false;
    let said: BodySayResult | null = null;
    void body.say('Bonjour.').then((result) => {
      said = result;
    });

    // nebi-cockpit itself waits up to 2 s for the robot to start the intercom.
    await clock.advance(4_999);
    expect(said).toBeNull();
    await clock.advance(1);

    expect(said).toEqual({
      ok: false,
      error: "nebi-cockpit's intercom did not answer within 5 s",
    });
    expect(intercom.story).toEqual(['start', 'stop']);
  });

  it("drops the robot's microphone, which changes nothing and is never logged", async () => {
    const logs: LogRecord[] = [];
    const { clock, intercom, body } = startVoiceTest({ speech: makeSpeech(3), logs });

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
    const { intercom, body } = startVoiceTest({ render });

    const said = await body.say('Bonjour.');

    expect(said).toEqual({ ok: false, error });
    expect(intercom.urls).toEqual([]);
  });
});

/** What the presenter is told to do when nebi-cockpit, or the robot behind it, is not ready. */
const WHAT_TO_DO =
  'Start nebi-cockpit with: scripts/robot-cockpit.sh start, which runs its simulator, or ' +
  'BENI_COCKPIT_SIM=off scripts/robot-cockpit.sh start for the real robot, which you then ' +
  "connect from the cockpit's page. After the robot was switched off, put it back on the Wi-Fi " +
  'with: uv run --locked --project robot nebi setup-wifi (see Robot output in the README).';

/** When the fake cockpit heard each of what it heard as this, in milliseconds of the fake clock. */
function timesOf(intercom: FakeIntercom, heard: string): number[] {
  return intercom.heard.flatMap((message) =>
    (message.kind === 'audio' ? 'audio' : message.command) === heard ? [message.at] : [],
  );
}
