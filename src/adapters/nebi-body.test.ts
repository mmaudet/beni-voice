import { setTimeout as sleep } from 'node:timers/promises';

import { afterEach, describe, expect, it } from 'vitest';

import type { LogFields, RobotBody } from '../conversation/ports.ts';
import {
  closeFakeHttpServers,
  type FakeHttpServer,
  type FakeRoutes,
  type RecordedRequest,
  startFakeHttpServer,
} from './fake-http-server.ts';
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

/** The body, whose logs go to logs, for a session that ends with the test unless it ends first. */
function makeBody(
  cockpit: FakeHttpServer,
  logs: LogRecord[] = [],
  session = new AbortController(),
): RobotBody {
  sessions.push(session);
  return makeNebiBody({
    url: cockpit.url,
    signal: session.signal,
    resumeCheckMs: RESUME_CHECK_MS,
    logger: {
      info: (event, fields = {}) => {
        logs.push({ level: 'info', event, fields });
      },
      warn: (event, fields = {}) => {
        logs.push({ level: 'warn', event, fields });
      },
      error: (event, fields = {}) => {
        logs.push({ level: 'error', event, fields });
      },
    },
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

  it('does not speak yet, and has nothing to cancel', async () => {
    const cockpit = await startFakeHttpServer(cockpitWith(READY));
    const body = makeBody(cockpit);

    const said = await body.say('Bonjour, je suis Beni.');

    expect(said.ok).toBe(false);
    expect(await body.cancelSpeech()).toEqual({ ok: true });
  });
});
