import { setTimeout as sleep } from 'node:timers/promises';

import { afterEach, describe, expect, it } from 'vitest';

import { encodeWav } from '../audio/wav.ts';
import type {
  BodyCommandResult,
  BodySayResult,
  LogFields,
  Logger,
  RobotBody,
  Synthesis,
} from '../conversation/ports.ts';
import type { SpeechMeter } from '../measuring/meters.ts';
import { FakeClock } from './fake-clock.ts';
import {
  closeFakeHttpServers,
  type FakeHttpServer,
  type FakeRoutes,
  type RecordedRequest,
  startFakeHttpServer,
} from './fake-http-server.ts';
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
 * How often the body's mode is read while a skipped LED change waits, or the newest LED change
 * follows the robot's posture, short for the tests.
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

/** How long the stop of the robot may take to show on its eyes, which a check finds. */
const STOP_SHOWN_MS = 1_000;

/**
 * How long it may take with the checks that the body makes by default, every half second: the half
 * second, then as long again for the two requests that the check makes, the read and the hand-back,
 * and for a busy machine.
 */
const STOP_SHOWN_BY_DEFAULT_MS = 1_000;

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

/** nebi-cockpit, whose status reports this telemetry, which refuses to hand the eyes back. */
function cockpitRefusingTheHandBack(telemetry: unknown): FakeRoutes {
  return {
    routes: {
      ...cockpitWith(telemetry).routes,
      'POST /api/eyes/release': { status: 503, body: { detail: 'robot not connected' } },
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

/** The request that lights the LEDs amber, held at 25 frames a second. */
const AMBER_REQUEST = {
  route: 'POST /api/eyes/color',
  body: { r: 255, g: 110, b: 0, w: 0, hold_sec: null, refresh_hz: 25 },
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

/** Whether the cockpit has been sent this very request, a route and a body. */
function hasRequest(cockpit: FakeHttpServer, wanted: RecordedRequest): boolean {
  return cockpit.requests.some(
    ({ route, body }) =>
      route === wanted.route && JSON.stringify(body) === JSON.stringify(wanted.body),
  );
}

function countStatusReads(cockpit: FakeHttpServer): number {
  return cockpit.requests.filter(({ route }) => route === 'GET /api/status').length;
}

/**
 * What Beni asks of the eyes in each phase but the hand-back: a color for each, black while it is
 * idle. A robot that sits shows each as asked, and one that stands keeps its own eyes, whichever it
 * is (ADR 0003), so each follows the robot's posture.
 */
interface ChangeByPosture {
  /** What the LEDs show, as the gate logs it. */
  readonly leds: 'soft-white' | 'blue' | 'amber' | 'off';
  readonly run: (body: RobotBody) => Promise<BodyCommandResult>;
  /** The request that shows it on a robot that sits. */
  readonly request: RecordedRequest;
}

const SOFT_WHITE_CHANGE: ChangeByPosture = {
  leds: 'soft-white',
  run: (body) => body.lightLeds('soft-white'),
  request: SOFT_WHITE_REQUEST,
};
const BLUE_CHANGE: ChangeByPosture = {
  leds: 'blue',
  run: (body) => body.lightLeds('blue'),
  request: BLUE_REQUEST,
};
const AMBER_CHANGE: ChangeByPosture = {
  leds: 'amber',
  run: (body) => body.lightLeds('amber'),
  request: AMBER_REQUEST,
};
const OFF_CHANGE: ChangeByPosture = {
  leds: 'off',
  run: (body) => body.turnLedsOff(),
  request: OFF_REQUEST,
};
const CHANGES_BY_POSTURE: readonly ChangeByPosture[] = [
  SOFT_WHITE_CHANGE,
  BLUE_CHANGE,
  AMBER_CHANGE,
  OFF_CHANGE,
];

/** Each of the changes by posture, with each of the cases, for a table of tests. */
function acrossTheChanges<Case extends object>(cases: readonly Case[]): (ChangeByPosture & Case)[] {
  return CHANGES_BY_POSTURE.flatMap((change) => cases.map((one) => ({ ...change, ...one })));
}

/**
 * The requests that show a change on the eyes of a robot that is in this posture, then in the
 * other: the color of the change while it sits, the robot's own eyes while it stands.
 */
function requestsFor(
  request: RecordedRequest,
  firstPosture: 'standing' | 'seated',
): RecordedRequest[] {
  return firstPosture === 'seated' ? [request, RELEASE_REQUEST] : [RELEASE_REQUEST, request];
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

  it("returns nebi-cockpit's reason when no robot is connected to it, which leaves its status with no telemetry", async () => {
    const cockpit = await startFakeHttpServer({
      routes: {
        'GET /api/status': { status: 200, body: { connected: false, telemetry: null } },
        'POST /api/eyes/color': { status: 503, body: { detail: 'robot not connected' } },
      },
    });

    const result = await makeBody(cockpit).lightLeds('amber');

    expect(result).toEqual({ ok: false, error: 'robot not connected' });
  });

  it('makes the last LED change skipped once the robot is resumed, and logs it', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith(PAUSED));
    const logs: LogRecord[] = [];
    const body = makeBody(cockpit, logs);
    await body.lightLeds('blue');
    await body.turnLedsOff();

    cockpit.changeAnswer(cockpitWith(READY));

    // The body logs the change once the cockpit's answer is back, after it recorded the request.
    expect(
      await waitUntil(() => logs.some(({ event }) => event === 'leds_restored'), RESUME_SHOWN_MS),
    ).toBe(true);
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

describe("Beni's eyes, seated and standing", () => {
  it.each(
    acrossTheChanges([
      { posture: 'BALANCING' },
      { posture: 'MOTOR_RESET' },
      { posture: 'JOINT_POS_CTRL' },
      { posture: 'FOLDING' },
      { posture: 'STATE_4' },
      { posture: 'UNKNOWN' },
    ]),
  )(
    'asks no color for $leds, but hands the eyes back to the robot, while it stands in $posture',
    async ({ run, posture }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture(posture)));

      const result = await run(makeBody(cockpit));

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);
    },
  );

  it.each(
    acrossTheChanges([
      { telemetry: inPosture('FOLDED'), posture: 'FOLDED' },
      { telemetry: READY, posture: 'no posture' },
      { telemetry: { posture_name: null }, posture: 'a null posture' },
      { telemetry: { posture_name: 3 }, posture: 'a posture that is no name' },
    ]),
  )(
    'shows $leds as asked while the robot sits, with $posture',
    async ({ run, request, telemetry }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(telemetry));

      const result = await run(makeBody(cockpit));

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([request]);
    },
  );

  it.each(
    acrossTheChanges([
      { why: 'it has no telemetry of the robot', answer: cockpitWith(null) },
      { why: 'it refuses to give its status', answer: cockpitRefusingItsStatus() },
    ]),
  )(
    'shows $leds, as for a robot that sits, when the status cannot be read, as $why',
    async ({ run, request, answer }) => {
      const cockpit = await startFakeHttpServer(answer);

      const result = await run(makeBody(cockpit));

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([request]);
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'hands the eyes back to the robot once the status can be read again and the robot stands, after $leds',
    async ({ run, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(null));
      await run(makeBody(cockpit));

      cockpit.changeAnswer(cockpitWith(inPosture('BALANCING')));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, POSTURE_SHOWN_MS)).toBe(
        true,
      );
      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST]);
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'leaves the eyes alone, and fails, when the status cannot be read after the robot was found stopped, then lets the posture decide, with $leds',
    async ({ run }) => {
      const cockpit = await startFakeHttpServer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));
      const body = makeBody(cockpit);
      await run(body);

      cockpit.changeAnswer(cockpitWith(null));
      const result = await run(body);
      await sleep(NOTHING_HAPPENS_MS);

      expect(result.ok).toBe(false);
      expect(findLedRequests(cockpit)).toEqual([]);

      cockpit.changeAnswer(cockpitWith(inPosture('BALANCING')));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 0, RESUME_SHOWN_MS)).toBe(
        true,
      );
      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);
    },
  );

  it.each([{ posture: 'FOLDED' }, { posture: 'BALANCING' }])(
    'hands the eyes back when it is asked to, in $posture',
    async ({ posture }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture(posture)));

      const result = await makeBody(cockpit).releaseLeds();

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);
    },
  );

  it.each([
    { why: 'it has no telemetry of the robot', answer: cockpitWith(null) },
    { why: 'it refuses to give its status', answer: cockpitRefusingItsStatus() },
  ])(
    'hands the eyes back, as for a robot that sits, when the status cannot be read, as $why',
    async ({ answer }) => {
      const cockpit = await startFakeHttpServer(answer);

      const result = await makeBody(cockpit).releaseLeds();

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);
    },
  );

  it.each(
    acrossTheChanges([
      { what: 'stands up', before: 'FOLDED', after: 'BALANCING', first: 'seated' as const },
      { what: 'sits down', before: 'BALANCING', after: 'FOLDED', first: 'standing' as const },
    ]),
  )(
    'switches the eyes within a check of the posture once the robot $what, while $leds is the newest change',
    async ({ run, request, before, after, first }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture(before)));
      await run(makeBody(cockpit));

      cockpit.changeAnswer(cockpitWith(inPosture(after)));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, POSTURE_SHOWN_MS)).toBe(
        true,
      );
      expect(findLedRequests(cockpit)).toEqual(requestsFor(request, first));
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'switches the eyes within about half a second of the posture with the checks that the body makes by default, while $leds is the newest change',
    async ({ run, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      await run(makeBody(cockpit, [], new AbortController(), null));

      cockpit.changeAnswer(cockpitWith(inPosture('BALANCING')));

      expect(
        await waitUntil(() => findLedRequests(cockpit).length > 1, POSTURE_SHOWN_BY_DEFAULT_MS),
      ).toBe(true);
      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST]);
    },
  );

  it.each(
    acrossTheChanges([
      { before: 'FOLDED', after: 'BALANCING', first: 'seated' as const },
      { before: 'BALANCING', after: 'FOLDED', first: 'standing' as const },
    ]),
  )(
    'keeps the eyes of $leds as they are while the status cannot be read, $before then $after, and follows the posture again once it can',
    async ({ run, request, before, after, first }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture(before)));
      await run(makeBody(cockpit));

      cockpit.changeAnswer(cockpitWith(null));
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(cockpit)).toEqual([requestsFor(request, first)[0]]);

      cockpit.changeAnswer(cockpitWith(inPosture(after)));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, POSTURE_SHOWN_MS)).toBe(
        true,
      );
      expect(findLedRequests(cockpit)).toEqual(requestsFor(request, first));
    },
  );

  it.each([
    { older: SOFT_WHITE_CHANGE, newer: BLUE_CHANGE },
    { older: BLUE_CHANGE, newer: AMBER_CHANGE },
    { older: AMBER_CHANGE, newer: OFF_CHANGE },
    { older: OFF_CHANGE, newer: SOFT_WHITE_CHANGE },
  ])(
    'follows the posture for $newer.leds, the newest change, and never for $older.leds, which it replaced',
    async ({ older, newer }) => {
      const standingUp = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      const standingBody = makeBody(standingUp);
      await older.run(standingBody);
      await newer.run(standingBody);
      const sittingDown = await startFakeHttpServer(cockpitWith(inPosture('BALANCING')));
      const sittingBody = makeBody(sittingDown);
      await older.run(sittingBody);
      await newer.run(sittingBody);

      standingUp.changeAnswer(cockpitWith(inPosture('BALANCING')));
      sittingDown.changeAnswer(cockpitWith(inPosture('FOLDED')));
      expect(
        await waitUntil(
          () => findLedRequests(standingUp).length > 2 && findLedRequests(sittingDown).length > 2,
          POSTURE_SHOWN_MS,
        ),
      ).toBe(true);
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(standingUp)).toEqual([older.request, newer.request, RELEASE_REQUEST]);
      expect(findLedRequests(sittingDown)).toEqual([
        RELEASE_REQUEST,
        RELEASE_REQUEST,
        newer.request,
      ]);
    },
  );

  it.each(
    acrossTheChanges([
      { before: 'FOLDED', after: 'BALANCING' },
      { before: 'BALANCING', after: 'FOLDED' },
    ]),
  )(
    'leaves the eyes as the hand-back made them after $leds, whatever the posture becomes, $before then $after',
    async ({ run, request, before, after }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture(before)));
      const body = makeBody(cockpit);
      await run(body);
      await body.releaseLeds();

      cockpit.changeAnswer(cockpitWith(inPosture(after)));
      await sleep(NOTHING_HAPPENS_MS);

      const [first] = requestsFor(request, before === 'FOLDED' ? 'seated' : 'standing');
      expect(findLedRequests(cockpit)).toEqual([first, RELEASE_REQUEST]);
    },
  );

  it.each(
    acrossTheChanges([
      { mode: 'PAUSED', stopped: PAUSED, posture: 'FOLDED' },
      { mode: 'PAUSED', stopped: PAUSED, posture: 'BALANCING' },
      { mode: 'FAULT', stopped: FAULT, posture: 'FOLDED' },
      { mode: 'FAULT', stopped: FAULT, posture: 'BALANCING' },
    ]),
  )(
    'leaves the eyes of a $mode robot alone in $posture, and logs $leds skipped',
    async ({ run, leds, mode, stopped, posture }) => {
      const cockpit = await startFakeHttpServer(cockpitWith({ ...stopped, ...inPosture(posture) }));
      const logs: LogRecord[] = [];

      const result = await run(makeBody(cockpit, logs));

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([]);
      expect(logs).toEqual([{ level: 'info', event: 'leds_skipped', fields: { leds, mode } }]);
    },
  );

  it.each(
    acrossTheChanges([
      { stopped: PAUSED, before: 'FOLDED', after: 'FOLDED' },
      { stopped: PAUSED, before: 'BALANCING', after: 'BALANCING' },
      { stopped: PAUSED, before: 'FOLDED', after: 'BALANCING' },
      { stopped: FAULT, before: 'BALANCING', after: 'FOLDED' },
    ]),
  )(
    'lets the posture decide the eyes once the robot runs again, $before then $after, for $leds',
    async ({ run, leds, request, stopped, before, after }) => {
      const cockpit = await startFakeHttpServer(cockpitWith({ ...stopped, ...inPosture(before) }));
      const logs: LogRecord[] = [];
      await run(makeBody(cockpit, logs));

      cockpit.changeAnswer(cockpitWith(inPosture(after)));

      // The body logs the change once the cockpit's answer is back, after it recorded the request.
      expect(
        await waitUntil(() => logs.some(({ event }) => event === 'leds_restored'), RESUME_SHOWN_MS),
      ).toBe(true);
      expect(findLedRequests(cockpit)).toEqual([after === 'FOLDED' ? request : RELEASE_REQUEST]);
      expect(logs).toContainEqual({
        level: 'info',
        event: 'leds_restored',
        fields: { leds, mode: 'READY' },
      });
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'goes on following the posture once $leds is made after the robot ran again',
    async ({ run, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));
      await run(makeBody(cockpit));
      cockpit.changeAnswer(cockpitWith(inPosture('FOLDED')));
      expect(await waitUntil(() => findLedRequests(cockpit).length > 0, RESUME_SHOWN_MS)).toBe(
        true,
      );

      cockpit.changeAnswer(cockpitWith(inPosture('BALANCING')));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, POSTURE_SHOWN_MS)).toBe(
        true,
      );
      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST]);
    },
  );

  it.each(
    acrossTheChanges([
      { mode: 'PAUSED', stopped: PAUSED },
      { mode: 'FAULT', stopped: FAULT },
    ]),
  )(
    'leaves the eyes alone while the robot is $mode, once it handed them back, whatever its posture becomes, then lets the posture decide, with $leds',
    async ({ run, request, stopped }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      await run(makeBody(cockpit));

      cockpit.changeAnswer(cockpitWith({ ...stopped, ...inPosture('BALANCING') }));
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST]);

      cockpit.changeAnswer(cockpitWith(inPosture('BALANCING')));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 2, RESUME_SHOWN_MS)).toBe(
        true,
      );
      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST, RELEASE_REQUEST]);
    },
  );

  it('makes a change after the check of the posture that is under way, which holds the changes behind it for as long as it reads, and after no other', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
    const body = makeBody(cockpit);
    await body.lightLeds('soft-white');
    const readsBefore = countStatusReads(cockpit);
    // The answer to the check that comes next is held back, as a cockpit that is slow gives it.
    const releaseTheRead = cockpit.holdNextAnswer();
    expect(await waitUntil(() => countStatusReads(cockpit) > readsBefore, POSTURE_SHOWN_MS)).toBe(
      true,
    );

    const blue = body.lightLeds('blue');
    await sleep(NOTHING_HAPPENS_MS);

    expect(findLedRequests(cockpit)).toEqual([SOFT_WHITE_REQUEST]);

    releaseTheRead();

    expect(await blue).toEqual({ ok: true });
    expect(findLedRequests(cockpit)).toEqual([SOFT_WHITE_REQUEST, BLUE_REQUEST]);
    // The change made its own read, behind the one under way, and no other check came before it.
    expect(countStatusReads(cockpit)).toBe(readsBefore + 2);
  });
});

describe("Beni's eyes in an emergency stop, or with a fatal alert", () => {
  it.each(
    acrossTheChanges([
      { mode: 'PAUSED', stopped: PAUSED, posture: 'FOLDED' },
      { mode: 'PAUSED', stopped: PAUSED, posture: 'BALANCING' },
      { mode: 'FAULT', stopped: FAULT, posture: 'FOLDED' },
      { mode: 'FAULT', stopped: FAULT, posture: 'BALANCING' },
    ]),
  )(
    'hands the eyes back to the robot, once, as a check finds it $mode in $posture, with $leds held',
    async ({ run, leds, request, mode, stopped, posture }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      const logs: LogRecord[] = [];
      await run(makeBody(cockpit, logs));

      cockpit.changeAnswer(cockpitWith({ ...stopped, ...inPosture(posture) }));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, STOP_SHOWN_MS)).toBe(true);
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST]);
      expect(logs).toEqual([{ level: 'info', event: 'leds_handed_back', fields: { leds, mode } }]);
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'hands the eyes back within about half a second of the stop with the checks that the body makes by default, with $leds held',
    async ({ run, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      await run(makeBody(cockpit, [], new AbortController(), null));

      cockpit.changeAnswer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));

      expect(
        await waitUntil(() => findLedRequests(cockpit).length > 1, STOP_SHOWN_BY_DEFAULT_MS),
      ).toBe(true);
      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST]);
    },
  );

  it.each(
    acrossTheChanges([
      { asked: [AMBER_CHANGE, OFF_CHANGE, BLUE_CHANGE] },
      { asked: [BLUE_CHANGE, SOFT_WHITE_CHANGE, AMBER_CHANGE] },
    ]),
  )(
    'asks no color while the robot is stopped, whatever is asked after $leds was held, then makes only the newest change once it runs again',
    async ({ run, leds, request, asked }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      const logs: LogRecord[] = [];
      const body = makeBody(cockpit, logs);
      await run(body);
      cockpit.changeAnswer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));
      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, STOP_SHOWN_MS)).toBe(true);

      for (const change of asked) {
        expect(await change.run(body)).toEqual({ ok: true });
      }
      await sleep(NOTHING_HAPPENS_MS);

      // Handed back once, at the stop; nothing of what was asked after was sent.
      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST]);

      cockpit.changeAnswer(cockpitWith(inPosture('FOLDED')));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 2, RESUME_SHOWN_MS)).toBe(
        true,
      );
      await sleep(NOTHING_HAPPENS_MS);
      const newest = asked.at(-1) ?? OFF_CHANGE;
      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST, newest.request]);
      expect(logs).toEqual([
        { level: 'info', event: 'leds_handed_back', fields: { leds, mode: 'PAUSED' } },
        ...asked.map((change) => ({
          level: 'info' as const,
          event: 'leds_skipped',
          fields: { leds: change.leds, mode: 'PAUSED' },
        })),
        {
          level: 'info',
          event: 'leds_restored',
          fields: { leds: newest.leds, mode: 'READY' },
        },
      ]);
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'hands the eyes back for the stop that a change reads first, and skips the change, with $leds held',
    async ({ run, leds, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      const logs: LogRecord[] = [];
      const body = makeBody(cockpit, logs);
      await run(body);
      const readsBefore = countStatusReads(cockpit);
      // The check that comes next is under way when the stop comes, so the change that is asked
      // after it is the one that reads the stop first.
      const releaseTheCheck = cockpit.holdNextAnswer();
      expect(await waitUntil(() => countStatusReads(cockpit) > readsBefore, POSTURE_SHOWN_MS)).toBe(
        true,
      );
      cockpit.changeAnswer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));

      const asked = BLUE_CHANGE.run(body);
      releaseTheCheck();

      expect(await asked).toEqual({ ok: true });
      await sleep(NOTHING_HAPPENS_MS);
      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST]);
      expect(logs).toEqual([
        { level: 'info', event: 'leds_skipped', fields: { leds: 'blue', mode: 'PAUSED' } },
        { level: 'info', event: 'leds_handed_back', fields: { leds, mode: 'PAUSED' } },
      ]);

      cockpit.changeAnswer(cockpitWith(inPosture('FOLDED')));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 2, RESUME_SHOWN_MS)).toBe(
        true,
      );
      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST, BLUE_REQUEST]);
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'hands the eyes back once the robot is found stopped just after it was read running and $leds went out',
    async ({ run, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      const logs: LogRecord[] = [];
      const body = makeBody(cockpit, logs);
      // The answer to the read of the change is held back, and the robot is stopped before the
      // change gets it: the change reads a robot that runs, and the color goes out over the stop.
      const releaseTheRead = cockpit.holdNextAnswer();
      const change = run(body);
      expect(await waitUntil(() => countStatusReads(cockpit) > 0, POSTURE_SHOWN_MS)).toBe(true);
      cockpit.changeAnswer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));
      releaseTheRead();

      expect(await change).toEqual({ ok: true });
      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, STOP_SHOWN_MS)).toBe(true);
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST]);
    },
  );

  it.each(
    acrossTheChanges([
      { why: 'it has no telemetry of the robot', answer: cockpitWith(null) },
      { why: 'it refuses to give its status', answer: cockpitRefusingItsStatus() },
    ]),
  )(
    'takes no status that cannot be read for a stop, with $leds held, as $why, and hands the eyes back once the status says so',
    async ({ run, request, answer }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      await run(makeBody(cockpit));

      cockpit.changeAnswer(answer);
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(cockpit)).toEqual([request]);

      cockpit.changeAnswer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, STOP_SHOWN_MS)).toBe(true);
      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST]);
    },
  );

  it.each(
    acrossTheChanges([
      { mode: 'PAUSED', stopped: PAUSED },
      { mode: 'FAULT', stopped: FAULT },
    ]),
  )(
    'asks nothing of the eyes when the robot is $mode while it stands, as $leds left them to the robot',
    async ({ run, stopped }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('BALANCING')));
      const logs: LogRecord[] = [];
      await run(makeBody(cockpit, logs));

      cockpit.changeAnswer(cockpitWith({ ...stopped, ...inPosture('BALANCING') }));
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);
      expect(logs).toEqual([]);
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'asks nothing of the eyes when the robot is stopped while Beni speaks, after $leds was handed back',
    async ({ run, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      const logs: LogRecord[] = [];
      const body = makeBody(cockpit, logs);
      await run(body);
      await body.releaseLeds();
      const readsWhileSpeaking = countStatusReads(cockpit);

      cockpit.changeAnswer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST]);
      expect(countStatusReads(cockpit)).toBe(readsWhileSpeaking);
      expect(logs).toEqual([]);
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'hands the eyes back at each stop, once, and shows $leds again each time the robot runs',
    async ({ run, leds, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      const logs: LogRecord[] = [];
      await run(makeBody(cockpit, logs));

      cockpit.changeAnswer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));
      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, STOP_SHOWN_MS)).toBe(true);
      cockpit.changeAnswer(cockpitWith(inPosture('FOLDED')));
      expect(await waitUntil(() => findLedRequests(cockpit).length > 2, RESUME_SHOWN_MS)).toBe(
        true,
      );
      cockpit.changeAnswer(cockpitWith({ ...FAULT, ...inPosture('FOLDED') }));
      expect(await waitUntil(() => findLedRequests(cockpit).length > 3, STOP_SHOWN_MS)).toBe(true);
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(cockpit)).toEqual([
        request,
        RELEASE_REQUEST,
        request,
        RELEASE_REQUEST,
      ]);
      expect(logs).toEqual([
        { level: 'info', event: 'leds_handed_back', fields: { leds, mode: 'PAUSED' } },
        { level: 'info', event: 'leds_restored', fields: { leds, mode: 'READY' } },
        { level: 'info', event: 'leds_handed_back', fields: { leds, mode: 'FAULT' } },
      ]);
    },
  );

  it.each(
    acrossTheChanges([
      { after: 'FOLDED', seen: 'shows its color again' },
      { after: 'BALANCING', seen: 'keeps its own eyes' },
    ]),
  )(
    'lets the posture decide once the robot runs again after the hand-back, which $seen, with $leds held',
    async ({ run, request, after }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      await run(makeBody(cockpit));
      cockpit.changeAnswer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));
      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, STOP_SHOWN_MS)).toBe(true);

      cockpit.changeAnswer(cockpitWith(inPosture(after)));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 2, RESUME_SHOWN_MS)).toBe(
        true,
      );
      await sleep(NOTHING_HAPPENS_MS);
      expect(findLedRequests(cockpit)).toEqual([
        request,
        RELEASE_REQUEST,
        after === 'FOLDED' ? request : RELEASE_REQUEST,
      ]);
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'logs a hand-back that nebi-cockpit refuses, and asks it again at the next check, never twice in one, while the stop holds, with $leds held',
    async ({ run, leds, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      const logs: LogRecord[] = [];
      await run(makeBody(cockpit, logs));

      cockpit.changeAnswer(cockpitRefusingTheHandBack({ ...PAUSED, ...inPosture('FOLDED') }));
      expect(await waitUntil(() => findLedRequests(cockpit).length > 3, STOP_SHOWN_MS)).toBe(true);
      cockpit.changeAnswer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));
      expect(
        await waitUntil(
          () => logs.some(({ event }) => event === 'leds_handed_back'),
          STOP_SHOWN_MS,
        ),
      ).toBe(true);
      await sleep(NOTHING_HAPPENS_MS);

      // The color, then one hand-back for each time that it went wrong, and the one that went well.
      const refusals = logs.filter(({ event }) => event === 'leds_failed');
      expect(refusals.length).toBeGreaterThan(2);
      expect(findLedRequests(cockpit)).toEqual([
        request,
        ...Array.from({ length: refusals.length + 1 }, () => RELEASE_REQUEST),
      ]);
      expect(logs).toEqual([
        ...refusals.map(() => ({
          level: 'warn' as const,
          event: 'leds_failed',
          fields: { leds, request: 'release', message: 'robot not connected' },
        })),
        { level: 'info', event: 'leds_handed_back', fields: { leds, mode: 'PAUSED' } },
      ]);
      // A check reads the status once and asks for at most one hand-back after it.
      const routes = cockpit.requests.map(({ route }) => route);
      expect(
        routes.some(
          (route, index) =>
            route === RELEASE_REQUEST.route && routes[index + 1] === RELEASE_REQUEST.route,
        ),
      ).toBe(false);
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'skips what is asked while a hand-back that nebi-cockpit refuses is asked again, and makes only the newest change once the robot runs, with $leds held',
    async ({ run, leds, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      const logs: LogRecord[] = [];
      const body = makeBody(cockpit, logs);
      await run(body);
      cockpit.changeAnswer(cockpitRefusingTheHandBack({ ...PAUSED, ...inPosture('FOLDED') }));
      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, STOP_SHOWN_MS)).toBe(true);

      expect(await BLUE_CHANGE.run(body)).toEqual({ ok: true });
      expect(await AMBER_CHANGE.run(body)).toEqual({ ok: true });
      cockpit.changeAnswer(cockpitRefusingTheHandBack(inPosture('FOLDED')));

      expect(await waitUntil(() => hasRequest(cockpit, AMBER_REQUEST), RESUME_SHOWN_MS)).toBe(true);
      await sleep(NOTHING_HAPPENS_MS);

      // The robot runs, so nothing hands the eyes back any more: the amber is the last request.
      const requests = findLedRequests(cockpit);
      expect(requests[0]).toEqual(request);
      expect(requests.at(-1)).toEqual(AMBER_REQUEST);
      expect(requests.slice(1, -1)).toEqual(requests.slice(1, -1).map(() => RELEASE_REQUEST));
      expect(logs.filter(({ event }) => event === 'leds_skipped')).toEqual([
        { level: 'info', event: 'leds_skipped', fields: { leds: 'blue', mode: 'PAUSED' } },
        { level: 'info', event: 'leds_skipped', fields: { leds: 'amber', mode: 'PAUSED' } },
      ]);
      expect(logs.filter(({ event }) => event === 'leds_restored')).toEqual([
        { level: 'info', event: 'leds_restored', fields: { leds: 'amber', mode: 'READY' } },
      ]);
      expect(logs.find(({ event }) => event === 'leds_failed')).toEqual({
        level: 'warn',
        event: 'leds_failed',
        fields: { leds, request: 'release', message: 'robot not connected' },
      });
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'hands the eyes back at a stop after nebi-cockpit refused the release that a stand-up asked, as $leds is on them still',
    async ({ run, leds, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      const logs: LogRecord[] = [];
      await run(makeBody(cockpit, logs));

      // The robot stands up, and the release that shows its own eyes is refused, which is not asked
      // again: the robot stands as far as the posture goes, though the color is on the eyes still.
      cockpit.changeAnswer(cockpitRefusingTheHandBack(inPosture('BALANCING')));
      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, POSTURE_SHOWN_MS)).toBe(
        true,
      );
      await sleep(NOTHING_HAPPENS_MS);
      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST]);

      cockpit.changeAnswer(cockpitWith({ ...PAUSED, ...inPosture('BALANCING') }));
      expect(await waitUntil(() => findLedRequests(cockpit).length > 2, STOP_SHOWN_MS)).toBe(true);
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST, RELEASE_REQUEST]);
      expect(logs).toEqual([
        { level: 'warn', event: 'leds_failed', fields: { leds, message: 'robot not connected' } },
        { level: 'info', event: 'leds_handed_back', fields: { leds, mode: 'PAUSED' } },
      ]);
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'hands the eyes back at a stop after nebi-cockpit refused the release of a change asked while the robot stood, as $leds is on them still',
    async ({ run, leds, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
      const logs: LogRecord[] = [];
      // With the checks that the body makes by default, none comes before the change does, which
      // finds that the robot stands.
      const body = makeBody(cockpit, logs, new AbortController(), null);
      await run(body);

      cockpit.changeAnswer(cockpitRefusingTheHandBack(inPosture('BALANCING')));
      const newer = leds === 'blue' ? AMBER_CHANGE : BLUE_CHANGE;
      expect((await newer.run(body)).ok).toBe(false);
      cockpit.changeAnswer(cockpitWith({ ...PAUSED, ...inPosture('BALANCING') }));

      // The body logs the hand-back once the cockpit has answered the request that it recorded.
      expect(
        await waitUntil(
          () => logs.some(({ event }) => event === 'leds_handed_back'),
          STOP_SHOWN_BY_DEFAULT_MS,
        ),
      ).toBe(true);
      expect(findLedRequests(cockpit)).toEqual([request, RELEASE_REQUEST, RELEASE_REQUEST]);
      // What the stop hands back is the color that is on the eyes, not the change that failed.
      expect(logs).toEqual([
        { level: 'info', event: 'leds_handed_back', fields: { leds, mode: 'PAUSED' } },
      ]);
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'asks nothing of the eyes while a robot that stood is stopped, though it sits down meanwhile, and shows $leds again once it runs',
    async ({ run, request }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('BALANCING')));
      const logs: LogRecord[] = [];
      await run(makeBody(cockpit, logs));

      cockpit.changeAnswer(cockpitWith({ ...PAUSED, ...inPosture('BALANCING') }));
      await sleep(NOTHING_HAPPENS_MS);
      cockpit.changeAnswer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));
      await sleep(NOTHING_HAPPENS_MS);

      // The release that stood for the change is all that the robot got.
      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);
      expect(logs).toEqual([]);

      cockpit.changeAnswer(cockpitWith(inPosture('FOLDED')));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, RESUME_SHOWN_MS)).toBe(
        true,
      );
      await sleep(NOTHING_HAPPENS_MS);
      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST, request]);
      // The change was followed, not skipped, so it is not said to be restored either.
      expect(logs).toEqual([]);
    },
  );

  it.each(
    acrossTheChanges([
      { mode: 'PAUSED', stopped: PAUSED },
      { mode: 'FAULT', stopped: FAULT },
    ]),
  )(
    'makes only the newest change asked while a robot that stood is $mode and sits down meanwhile, once it runs again, with $leds held',
    async ({ run, mode, stopped }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture('BALANCING')));
      const logs: LogRecord[] = [];
      const body = makeBody(cockpit, logs);
      await run(body);

      cockpit.changeAnswer(cockpitWith({ ...stopped, ...inPosture('BALANCING') }));
      await sleep(NOTHING_HAPPENS_MS);
      expect(await AMBER_CHANGE.run(body)).toEqual({ ok: true });
      expect(await BLUE_CHANGE.run(body)).toEqual({ ok: true });
      cockpit.changeAnswer(cockpitWith({ ...stopped, ...inPosture('FOLDED') }));
      await sleep(NOTHING_HAPPENS_MS);

      // Nothing was put on the eyes during the stop, though the robot sat down in it.
      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);

      cockpit.changeAnswer(cockpitWith(inPosture('FOLDED')));

      expect(await waitUntil(() => findLedRequests(cockpit).length > 1, RESUME_SHOWN_MS)).toBe(
        true,
      );
      await sleep(NOTHING_HAPPENS_MS);
      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST, BLUE_REQUEST]);
      expect(logs).toEqual([
        { level: 'info', event: 'leds_skipped', fields: { leds: 'amber', mode } },
        { level: 'info', event: 'leds_skipped', fields: { leds: 'blue', mode } },
        { level: 'info', event: 'leds_restored', fields: { leds: 'blue', mode: 'READY' } },
      ]);
    },
  );
});

describe("Beni's eyes as beni-voice ends", () => {
  it.each([
    { state: 'running and seated', answer: cockpitWith(inPosture('FOLDED')) },
    { state: 'running and standing', answer: cockpitWith(inPosture('BALANCING')) },
    { state: 'paused, seated', answer: cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }) },
    { state: 'paused, standing', answer: cockpitWith({ ...PAUSED, ...inPosture('BALANCING') }) },
    { state: 'faulted, seated', answer: cockpitWith({ ...FAULT, ...inPosture('FOLDED') }) },
    { state: 'faulted, standing', answer: cockpitWith({ ...FAULT, ...inPosture('BALANCING') }) },
    { state: 'with no status to read', answer: cockpitRefusingItsStatus() },
  ])(
    'hands the eyes back for good, whatever the robot is, when it is $state, and logs no change skipped',
    async ({ answer }) => {
      const cockpit = await startFakeHttpServer(answer);
      const logs: LogRecord[] = [];

      const result = await makeBody(cockpit, logs).releaseLedsForGood();

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);
      expect(logs).toEqual([]);
    },
  );

  it('hands the eyes back for good without waiting for a read of the robot, which a quit that cancels the session could not make', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));

    await makeBody(cockpit).releaseLedsForGood();

    expect(countStatusReads(cockpit)).toBe(0);
  });

  it('hands the eyes back for good after the session was aborted, as a quit during the startup checks leaves the black that they held', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
    const session = new AbortController();
    const body = makeBody(cockpit, [], session);
    await body.turnLedsOff();

    session.abort();
    const blue = await body.lightLeds('blue');
    const result = await body.releaseLedsForGood();

    expect(blue.ok).toBe(false);
    expect(result).toEqual({ ok: true });
    expect(findLedRequests(cockpit)).toEqual([OFF_REQUEST, RELEASE_REQUEST]);
  });

  it.each([
    { mode: 'PAUSED', stopped: PAUSED },
    { mode: 'FAULT', stopped: FAULT },
  ])(
    'hands the eyes back for good after the session was aborted while the robot is $mode, with a color that waited for the resume',
    async ({ stopped }) => {
      const cockpit = await startFakeHttpServer(
        cockpitWith({ ...stopped, ...inPosture('FOLDED') }),
      );
      const session = new AbortController();
      const body = makeBody(cockpit, [], session);
      await body.lightLeds('blue');

      session.abort();
      const result = await body.releaseLedsForGood();

      expect(result).toEqual({ ok: true });
      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);
    },
  );

  it.each(CHANGES_BY_POSTURE)(
    'never makes the $leds that waited for the resume once the eyes are handed back for good, whatever the robot becomes',
    async ({ run }) => {
      const cockpit = await startFakeHttpServer(cockpitWith({ ...PAUSED, ...inPosture('FOLDED') }));
      const body = makeBody(cockpit);
      await run(body);

      await body.releaseLedsForGood();

      // The hand-back did not wait for the robot to run again.
      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);

      cockpit.changeAnswer(cockpitWith(inPosture('FOLDED')));
      await sleep(NOTHING_HAPPENS_MS);
      cockpit.changeAnswer(cockpitWith(inPosture('BALANCING')));
      await sleep(NOTHING_HAPPENS_MS);

      expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);
    },
  );

  it.each(
    acrossTheChanges([
      { before: 'FOLDED', after: 'BALANCING' },
      { before: 'BALANCING', after: 'FOLDED' },
    ]),
  )(
    'neither follows the posture nor reads the robot once the eyes are handed back for good after $leds, $before then $after',
    async ({ run, request, before, after }) => {
      const cockpit = await startFakeHttpServer(cockpitWith(inPosture(before)));
      const body = makeBody(cockpit);
      await run(body);
      await body.releaseLedsForGood();
      const readsAtTheExit = countStatusReads(cockpit);

      cockpit.changeAnswer(cockpitWith(inPosture(after)));
      await sleep(NOTHING_HAPPENS_MS);

      const [first] = requestsFor(request, before === 'FOLDED' ? 'seated' : 'standing');
      expect(findLedRequests(cockpit)).toEqual([first, RELEASE_REQUEST]);
      expect(countStatusReads(cockpit)).toBe(readsAtTheExit);
    },
  );

  it('asks nothing of the eyes after it hands them back for good, and says that it went well', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
    const logs: LogRecord[] = [];
    const body = makeBody(cockpit, logs);
    await body.releaseLedsForGood();

    const afterwards = [
      await body.lightLeds('blue'),
      await body.turnLedsOff(),
      await body.releaseLeds(),
      await body.releaseLedsForGood(),
    ];

    expect(afterwards).toEqual([{ ok: true }, { ok: true }, { ok: true }, { ok: true }]);
    expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);
    expect(logs).toEqual([]);
  });

  it('makes the change that is under way before it hands the eyes back, the last request that the robot gets', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith(inPosture('FOLDED')));
    const body = makeBody(cockpit);
    // The answer to the read of the change is held back, as a cockpit that is slow gives it.
    const releaseTheRead = cockpit.holdNextAnswer();
    const blue = body.lightLeds('blue');
    expect(await waitUntil(() => countStatusReads(cockpit) > 0, POSTURE_SHOWN_MS)).toBe(true);

    const handedBack = body.releaseLedsForGood();
    await sleep(NOTHING_HAPPENS_MS);

    expect(findLedRequests(cockpit)).toEqual([]);

    releaseTheRead();

    expect(await blue).toEqual({ ok: true });
    expect(await handedBack).toEqual({ ok: true });
    expect(findLedRequests(cockpit)).toEqual([BLUE_REQUEST, RELEASE_REQUEST]);
  });

  it("returns nebi-cockpit's reason when it refuses the hand-back, and logs no change skipped", async () => {
    const cockpit = await startFakeHttpServer({
      routes: {
        ...cockpitWith(READY).routes,
        'POST /api/eyes/release': { status: 503, body: { detail: 'robot not connected' } },
      },
    });
    const logs: LogRecord[] = [];

    const result = await makeBody(cockpit, logs).releaseLedsForGood();

    expect(result).toEqual({ ok: false, error: 'robot not connected' });
    expect(logs).toEqual([]);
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

  it('gets ready at startup with the robot standing: hands its eyes back, as no color is asked of them', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith(inPosture('BALANCING')));
    const { clock, intercom, body } = startVoiceTest({ url: cockpit.url });

    const prepared = body.prepare();
    await clock.advance(0);
    expect(await prepared).toEqual({ ok: true });
    await clock.advance(3_000);

    expect(findLedRequests(cockpit)).toEqual([RELEASE_REQUEST]);
    expect(intercom.story).toEqual(['start', 'stop']);
  });

  it('is not ready when its LEDs cannot be turned off, which says what to do', async () => {
    const cockpit = await startFakeHttpServer({
      routes: {
        'GET /api/status': { status: 503, body: { detail: 'robot not connected' } },
        'POST /api/eyes/color': { status: 503, body: { detail: 'robot not connected' } },
      },
    });
    const { intercom, body } = startVoiceTest({ url: cockpit.url });

    expect(await body.prepare()).toEqual({
      ok: false,
      error:
        'The robot is not ready, as its LEDs could not be turned off: robot not connected. ' +
        WHAT_TO_DO,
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
