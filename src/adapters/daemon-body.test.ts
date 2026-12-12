import { afterEach, describe, expect, it } from 'vitest';

import type { LogFields, RobotBody } from '../conversation/ports.ts';
import { makeDaemonBody } from './daemon-body.ts';
import {
  closeFakeHttpServers,
  type FakeAnswer,
  type FakeHttpServer,
  startFakeHttpServer,
} from './fake-http-server.ts';

afterEach(closeFakeHttpServers);

interface LogRecord {
  readonly level: 'info' | 'warn';
  readonly event: string;
  readonly fields: LogFields;
}

const STATE_REQUEST = { route: 'GET /api/state', body: null };

/** The body, whose logs go to logs. */
function makeBody(daemon: FakeHttpServer, logs: LogRecord[] = []): RobotBody {
  return makeDaemonBody({
    url: daemon.url,
    signal: new AbortController().signal,
    logger: {
      info: (event, fields = {}) => {
        logs.push({ level: 'info', event, fields });
      },
      warn: (event, fields = {}) => {
        logs.push({ level: 'warn', event, fields });
      },
    },
  });
}

/** What the daemon answers any request with: done, and a state where the body is in this mode. */
function makeDaemonAnswer(mode: string): FakeAnswer {
  return { status: 200, body: { ok: true, data: { body_state: { mode } } } };
}

describe('the robot body, through the oh-my-beni daemon', () => {
  it.each([
    {
      command: 'disableSpeechSway',
      run: (body: RobotBody) => body.disableSpeechSway(),
      request: { route: 'POST /api/safety', body: { speech_body_sway: false } },
    },
    {
      command: 'say',
      run: (body: RobotBody) => body.say('Bonjour, je suis Beni.'),
      request: {
        route: 'POST /api/voice/say',
        body: { text: 'Bonjour, je suis Beni.', provider: 'http' },
      },
    },
  ])('sends $command as one request to its route', async ({ run, request }) => {
    const daemon = await startFakeHttpServer({ status: 200, body: { ok: true } });

    const result = await run(makeBody(daemon));

    expect(result).toEqual({ ok: true });
    expect(daemon.requests).toEqual([request]);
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
});
