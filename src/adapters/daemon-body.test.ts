import { setTimeout as sleep } from 'node:timers/promises';

import { afterEach, describe, expect, it } from 'vitest';

import type { LogFields, RobotBody } from '../conversation/ports.ts';
import { makeDaemonBody } from './daemon-body.ts';
import {
  closeFakeHttpServers,
  type FakeAnswer,
  type FakeHttpServer,
  type RecordedRequest,
  startFakeHttpServer,
} from './fake-http-server.ts';
import { waitUntil } from './wait-until.ts';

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

/** Longer than five readings of the body's mode while a skipped LED change waits. */
const WAITING_SPAN_MS = 150;

/** How long the robot's resume may take to show on its LEDs. */
const RESUME_SHOWN_MS = 1_000;

/** How long a request may take to reach the fake daemon. */
const REQUEST_SENT_MS = 1_000;

const LEDS_OFF_REQUEST = { route: 'POST /api/led/preset', body: { preset: 'off' } };

interface LogRecord {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly fields: LogFields;
}

const STATE_REQUEST = { route: 'GET /api/state', body: null };

/** The body, whose logs go to logs, for a session that ends with the test unless it ends first. */
function makeBody(
  daemon: FakeHttpServer,
  logs: LogRecord[] = [],
  session = new AbortController(),
): RobotBody {
  sessions.push(session);
  return makeDaemonBody({
    url: daemon.url,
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

/** What the daemon answers any request with: done, and a state where the body is in this mode. */
function makeDaemonAnswer(mode: string): FakeAnswer {
  return { status: 200, body: { ok: true, data: { body_state: { mode } } } };
}

function findLedRequests(daemon: FakeHttpServer): RecordedRequest[] {
  return daemon.requests.filter(({ route }) => route.startsWith('POST /api/led/'));
}

describe('the robot body, through the oh-my-beni daemon', () => {
  it.each([
    {
      command: 'disableSpeechSway',
      run: (body: RobotBody) => body.disableSpeechSway(),
      request: { route: 'POST /api/safety', body: { speech_body_sway: false } },
    },
    {
      command: 'cancelSpeech',
      run: (body: RobotBody) => body.cancelSpeech(),
      request: { route: 'POST /api/voice/cancel', body: null },
    },
  ])('sends $command as one request to its route', async ({ run, request }) => {
    const daemon = await startFakeHttpServer({ status: 200, body: { ok: true } });

    const result = await run(makeBody(daemon));

    expect(result).toEqual({ ok: true });
    expect(daemon.requests).toEqual([request]);
  });

  it('sends say as one request to its route, with the provider that has the daemon fetch the audio from beni-voice', async () => {
    const daemon = await startFakeHttpServer({ status: 200, body: { ok: true } });

    await makeBody(daemon).say('Bonjour, je suis Beni.');

    expect(daemon.requests).toEqual([
      {
        route: 'POST /api/voice/say',
        body: { text: 'Bonjour, je suis Beni.', provider: 'http' },
      },
    ]);
  });

  it.each([
    {
      answer: 'says that it completed',
      body: {
        ok: true,
        data: { spokenText: 'Bonjour, je suis Beni.', completed: true, audio: {} },
      },
      completed: true,
    },
    {
      answer: 'says that it did not complete, as it does for a speech that it cut before its end',
      body: { ok: true, data: { spokenText: 'Bonjour, je', completed: false, audio: {} } },
      completed: false,
    },
    {
      answer: 'does not say, so that the speech counts as said',
      body: { ok: true, data: { spokenText: 'Bonjour, je suis Beni.', audio: {} } },
      completed: true,
    },
    {
      answer: 'has no data, so that the speech counts as said',
      body: { ok: true },
      completed: true,
    },
    {
      answer: 'gives a completed that is no boolean, so that the speech counts as said',
      body: { ok: true, data: { completed: null } },
      completed: true,
    },
  ])(
    'tells whether the daemon said all of the text, when its answer to the request to speak $answer',
    async ({ body, completed }) => {
      const daemon = await startFakeHttpServer({ status: 200, body });

      const result = await makeBody(daemon).say('Bonjour, je suis Beni.');

      expect(result).toEqual({ ok: true, completed });
    },
  );

  it("settles the request to speak only once the daemon has answered it, which is what the follow-up window's margin counts from", async () => {
    const daemon = await startFakeHttpServer({ status: 200, body: { ok: true } });
    const releaseSayAnswer = daemon.holdNextAnswer();

    const saying = makeBody(daemon).say('Bonjour, je suis Beni.');
    const isSent = await waitUntil(() => daemon.requests.length === 1, REQUEST_SENT_MS);
    // What came first: the result of the request, or the end of the wait, which gives nothing.
    const resultWhileHeld = await Promise.race([saying, sleep(WAITING_SPAN_MS)]);
    releaseSayAnswer();

    expect(isSent).toBe(true);
    expect(resultWhileHeld).toBeUndefined();
    expect(await saying).toEqual({ ok: true, completed: true });
    expect(daemon.requests).toHaveLength(1);
  });

  it.each([
    {
      command: 'releaseLeds',
      run: (body: RobotBody) => body.releaseLeds(),
      request: { route: 'POST /api/led/preset', body: { preset: 'auto' } },
    },
    {
      command: 'turnLedsOff',
      run: (body: RobotBody) => body.turnLedsOff(),
      request: { route: 'POST /api/led/preset', body: { preset: 'off' } },
    },
  ])('reads the body mode, then sends $command to its route', async ({ run, request }) => {
    const daemon = await startFakeHttpServer(makeDaemonAnswer('READY'));

    const result = await run(makeBody(daemon));

    expect(result).toEqual({ ok: true });
    expect(daemon.requests).toEqual([STATE_REQUEST, request]);
  });

  it.each([
    { color: 'blue', pixel: 0x00_3c_ff_00 },
    { color: 'amber', pixel: 0xff_6e_00_00 },
    { color: 'soft-white', pixel: 0x40_2b_11_2d },
  ] as const)('lights all 14 LEDs $color, packed as 0xRRGGBBWW', async ({ color, pixel }) => {
    const daemon = await startFakeHttpServer(makeDaemonAnswer('READY'));

    const result = await makeBody(daemon).lightLeds(color);

    expect(result).toEqual({ ok: true });
    expect(daemon.requests).toEqual([
      STATE_REQUEST,
      {
        route: 'POST /api/led/pixels',
        body: { pixels: Array.from({ length: 14 }, () => pixel) },
      },
    ]);
  });

  it.each(['READY', 'HOLD'])('changes the LEDs of a robot in %s mode', async (mode) => {
    const daemon = await startFakeHttpServer(makeDaemonAnswer(mode));
    const logs: LogRecord[] = [];

    const result = await makeBody(daemon, logs).turnLedsOff();

    expect(result).toEqual({ ok: true });
    expect(daemon.requests.map(({ route }) => route)).toEqual([
      'GET /api/state',
      'POST /api/led/preset',
    ]);
    expect(logs).toEqual([]);
  });

  it.each(
    ['PAUSED', 'FAULT'].flatMap((mode) => [
      { mode, leds: 'blue', run: (body: RobotBody) => body.lightLeds('blue') },
      { mode, leds: 'released', run: (body: RobotBody) => body.releaseLeds() },
      { mode, leds: 'off', run: (body: RobotBody) => body.turnLedsOff() },
    ]),
  )(
    'leaves the LEDs of a robot in $mode mode alone, and logs the $leds change skipped',
    async ({ mode, leds, run }) => {
      const daemon = await startFakeHttpServer(makeDaemonAnswer(mode));
      const logs: LogRecord[] = [];

      const result = await run(makeBody(daemon, logs));

      expect(result).toEqual({ ok: true });
      expect(daemon.requests).toEqual([STATE_REQUEST]);
      expect(logs).toEqual([{ level: 'info', event: 'leds_skipped', fields: { leds, mode } }]);
    },
  );

  it('leaves the LEDs alone when the body mode cannot be read', async () => {
    const daemon = await startFakeHttpServer({
      status: 200,
      body: { ok: true, data: { body_state: {} } },
    });

    const result = await makeBody(daemon).lightLeds('amber');

    expect(result).toEqual({
      ok: false,
      error: 'the body mode could not be read: the daemon state has no body mode',
    });
    expect(daemon.requests).toEqual([STATE_REQUEST]);
  });

  it('makes the last LED change skipped once the robot is resumed, logs it, then stops reading', async () => {
    const daemon = await startFakeHttpServer(makeDaemonAnswer('PAUSED'));
    const logs: LogRecord[] = [];
    const body = makeBody(daemon, logs);
    await body.lightLeds('blue');
    await body.turnLedsOff();

    daemon.changeAnswer(makeDaemonAnswer('READY'));
    const isShown = await waitUntil(() => findLedRequests(daemon).length > 0, RESUME_SHOWN_MS);
    const requestsOnceShown = daemon.requests.length;
    await sleep(WAITING_SPAN_MS);

    expect(isShown).toBe(true);
    expect(findLedRequests(daemon)).toEqual([LEDS_OFF_REQUEST]);
    expect(logs.at(-1)).toEqual({
      level: 'info',
      event: 'leds_restored',
      fields: { leds: 'off', mode: 'READY' },
    });
    expect(daemon.requests).toHaveLength(requestsOnceShown);
  });

  it('reads the body mode only while a skipped LED change waits', async () => {
    const daemon = await startFakeHttpServer(makeDaemonAnswer('READY'));
    await makeBody(daemon).turnLedsOff();

    await sleep(WAITING_SPAN_MS);

    expect(daemon.requests.map(({ route }) => route)).toEqual([
      'GET /api/state',
      'POST /api/led/preset',
    ]);
  });

  it('drops a skipped LED change once a newer one is made', async () => {
    const daemon = await startFakeHttpServer(makeDaemonAnswer('PAUSED'));
    const body = makeBody(daemon);
    await body.lightLeds('blue');

    daemon.changeAnswer(makeDaemonAnswer('READY'));
    await body.turnLedsOff();
    await sleep(WAITING_SPAN_MS);

    expect(findLedRequests(daemon)).toEqual([LEDS_OFF_REQUEST]);
  });

  it('never makes a skipped LED change after a newer one asked while it is made', async () => {
    const daemon = await startFakeHttpServer(makeDaemonAnswer('PAUSED'));
    const body = makeBody(daemon);
    await body.lightLeds('blue');
    daemon.changeAnswer(makeDaemonAnswer('READY'));
    const releaseResumeReading = daemon.holdNextAnswer();
    const isReading = await waitUntil(() => daemon.requests.length === 2, RESUME_SHOWN_MS);

    const newer = body.turnLedsOff();
    await sleep(WAITING_SPAN_MS);
    releaseResumeReading();
    const result = await newer;

    expect(isReading).toBe(true);
    expect(result).toEqual({ ok: true });
    expect(findLedRequests(daemon).map(({ route }) => route)).toEqual([
      'POST /api/led/pixels',
      'POST /api/led/preset',
    ]);
    expect(findLedRequests(daemon).at(-1)).toEqual(LEDS_OFF_REQUEST);
  });

  it('makes the LED change skipped in each pause once the robot is resumed', async () => {
    const daemon = await startFakeHttpServer(makeDaemonAnswer('PAUSED'));
    const body = makeBody(daemon);
    await body.lightLeds('blue');
    daemon.changeAnswer(makeDaemonAnswer('READY'));
    const isFirstShown = await waitUntil(
      () => findLedRequests(daemon).length === 1,
      RESUME_SHOWN_MS,
    );

    daemon.changeAnswer(makeDaemonAnswer('PAUSED'));
    await body.turnLedsOff();
    daemon.changeAnswer(makeDaemonAnswer('READY'));
    const isSecondShown = await waitUntil(
      () => findLedRequests(daemon).length === 2,
      RESUME_SHOWN_MS,
    );

    expect([isFirstShown, isSecondShown]).toEqual([true, true]);
    expect(findLedRequests(daemon).at(-1)).toEqual(LEDS_OFF_REQUEST);
  });

  it('logs a skipped LED change that the daemon refuses once resumed, and does not retry it', async () => {
    const daemon = await startFakeHttpServer(makeDaemonAnswer('PAUSED'));
    const logs: LogRecord[] = [];
    await makeBody(daemon, logs).turnLedsOff();
    daemon.changeAnswer(makeDaemonAnswer('READY'));
    const releaseResumeReading = daemon.holdNextAnswer();
    const isReading = await waitUntil(() => daemon.requests.length === 2, RESUME_SHOWN_MS);

    daemon.changeAnswer({ status: 409, body: { ok: false, error: 'the LEDs are locked' } });
    releaseResumeReading();
    const isTried = await waitUntil(() => findLedRequests(daemon).length > 0, RESUME_SHOWN_MS);
    // A retry would now find the robot resumed, and make the change again.
    daemon.changeAnswer(makeDaemonAnswer('READY'));
    await sleep(WAITING_SPAN_MS);

    expect([isReading, isTried]).toEqual([true, true]);
    expect(findLedRequests(daemon)).toEqual([LEDS_OFF_REQUEST]);
    expect(logs.at(-1)).toEqual({
      level: 'warn',
      event: 'leds_failed',
      fields: { leds: 'off', message: 'the LEDs are locked' },
    });
  });

  it('makes the newest LED change once the robot is resumed, even one it could not check', async () => {
    const daemon = await startFakeHttpServer(makeDaemonAnswer('PAUSED'));
    const body = makeBody(daemon);
    await body.lightLeds('blue');
    daemon.changeAnswer({ status: 200, body: { ok: true, data: { body_state: {} } } });
    const unchecked = await body.turnLedsOff();

    daemon.changeAnswer(makeDaemonAnswer('READY'));
    const isShown = await waitUntil(() => findLedRequests(daemon).length > 0, RESUME_SHOWN_MS);

    expect(unchecked.ok).toBe(false);
    expect(isShown).toBe(true);
    expect(findLedRequests(daemon)).toEqual([LEDS_OFF_REQUEST]);
  });

  it('stops waiting for the resume once its session ends', async () => {
    const daemon = await startFakeHttpServer(makeDaemonAnswer('PAUSED'));
    const session = new AbortController();
    await makeBody(daemon, [], session).turnLedsOff();

    session.abort();
    daemon.changeAnswer(makeDaemonAnswer('READY'));
    await sleep(WAITING_SPAN_MS);

    expect(findLedRequests(daemon)).toEqual([]);
  });

  it.each([true, false])(
    'reads the speech sway setting back from the daemon state: %s',
    async (enabled) => {
      const daemon = await startFakeHttpServer({
        status: 200,
        body: {
          ok: true,
          data: { body_state: { digest: { speech_body_sway: enabled, is_paused: false } } },
        },
      });

      const reading = await makeBody(daemon).fetchSpeechSway();

      expect(reading).toEqual({ ok: true, enabled });
      expect(daemon.requests).toEqual([STATE_REQUEST]);
    },
  );

  it('cannot read the speech sway setting back from a state without it', async () => {
    const daemon = await startFakeHttpServer({
      status: 200,
      body: { ok: true, data: { body_state: { digest: {} } } },
    });

    const reading = await makeBody(daemon).fetchSpeechSway();

    expect(reading).toEqual({
      ok: false,
      error: 'the daemon state has no speech_body_sway setting',
    });
  });

  it("returns the daemon's reason when it refuses a command", async () => {
    const daemon = await startFakeHttpServer({
      status: 400,
      body: { ok: false, error: 'Robot is PAUSED; resume required before speaking' },
    });

    const result = await makeBody(daemon).say('Bonjour.');

    expect(result).toEqual({
      ok: false,
      error: 'Robot is PAUSED; resume required before speaking',
    });
  });

  it('returns the HTTP status of a refusal without a reason', async () => {
    const daemon = await startFakeHttpServer({ status: 500, body: null });

    const result = await makeBody(daemon).disableSpeechSway();

    expect(result).toEqual({ ok: false, error: 'HTTP 500' });
  });

  it('says which daemon did not answer', async () => {
    const daemon = await startFakeHttpServer({ status: 200, body: { ok: true } });
    await daemon.close();

    const result = await makeBody(daemon).turnLedsOff();

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(
      `the robot's daemon at ${daemon.url} did not answer`,
    );
  });

  it('gets ready at startup by turning the LEDs off', async () => {
    const daemon = await startFakeHttpServer(makeDaemonAnswer('READY'));

    const prepared = await makeBody(daemon).prepare();

    expect(prepared).toEqual({ ok: true });
    expect(findLedRequests(daemon)).toEqual([LEDS_OFF_REQUEST]);
  });

  it('is not ready when its LEDs cannot be turned off, and says to start the daemon', async () => {
    const daemon = await startFakeHttpServer({ status: 500, body: null });

    const prepared = await makeBody(daemon).prepare();

    expect(prepared).toEqual({
      ok: false,
      error:
        'The robot is not ready, as its LEDs could not be turned off: the body mode could not ' +
        'be read: HTTP 500. Start the mock daemon with: scripts/robot-daemon.sh start',
    });
  });
});
