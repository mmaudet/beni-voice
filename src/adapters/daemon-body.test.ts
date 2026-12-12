import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import type { RobotBody } from '../conversation/ports.ts';
import { makeDaemonBody } from './daemon-body.ts';

interface DaemonRequest {
  /** The method and path, such as "POST /api/safety". */
  readonly route: string;
  readonly body: unknown;
}

interface FakeDaemon {
  readonly url: string;
  readonly requests: DaemonRequest[];
}

const runningDaemons: Server[] = [];

afterEach(async () => {
  await Promise.all(
    runningDaemons.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
});

/** A fake oh-my-beni daemon: it records each request and gives every one the same answer. */
async function startFakeDaemon(status: number, answer: unknown): Promise<FakeDaemon> {
  const requests: DaemonRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      requests.push({
        route: `${request.method ?? '?'} ${request.url ?? '?'}`,
        body: text === '' ? null : (JSON.parse(text) as unknown),
      });
      response.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
      response.end(JSON.stringify(answer));
    });
  });
  runningDaemons.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the fake daemon has no port');
  }
  return { url: `http://127.0.0.1:${String(address.port)}`, requests };
}

function makeBody(daemon: FakeDaemon): RobotBody {
  return makeDaemonBody({ url: daemon.url, signal: new AbortController().signal });
}

describe('the robot body, through the oh-my-beni daemon', () => {
  it.each([
    {
      command: 'disableSpeechSway',
      run: (body: RobotBody) => body.disableSpeechSway(),
      request: { route: 'POST /api/safety', body: { speech_body_sway: false } },
    },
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
    {
      command: 'say',
      run: (body: RobotBody) => body.say('Bonjour, je suis Beni.'),
      request: {
        route: 'POST /api/voice/say',
        body: { text: 'Bonjour, je suis Beni.', provider: 'http' },
      },
    },
  ])('sends $command as one request to its route', async ({ run, request }) => {
    const daemon = await startFakeDaemon(200, { ok: true });

    const result = await run(makeBody(daemon));

    expect(result).toEqual({ ok: true });
    expect(daemon.requests).toEqual([request]);
  });

  it.each([
    { color: 'blue', pixel: 0x00_3c_ff_00 },
    { color: 'amber', pixel: 0xff_6e_00_00 },
  ] as const)('lights all 14 LEDs $color, packed as 0xRRGGBBWW', async ({ color, pixel }) => {
    const daemon = await startFakeDaemon(200, { ok: true });

    const result = await makeBody(daemon).lightLeds(color);

    expect(result).toEqual({ ok: true });
    expect(daemon.requests).toEqual([
      {
        route: 'POST /api/led/pixels',
        body: { pixels: Array.from({ length: 14 }, () => pixel) },
      },
    ]);
  });

  it.each([true, false])(
    'reads the speech sway setting back from the daemon state: %s',
    async (enabled) => {
      const daemon = await startFakeDaemon(200, {
        ok: true,
        data: { body_state: { digest: { speech_body_sway: enabled, is_paused: false } } },
      });

      const reading = await makeBody(daemon).fetchSpeechSway();

      expect(reading).toEqual({ ok: true, enabled });
      expect(daemon.requests).toEqual([{ route: 'GET /api/state', body: null }]);
    },
  );

  it('cannot read the speech sway setting back from a state without it', async () => {
    const daemon = await startFakeDaemon(200, { ok: true, data: { body_state: { digest: {} } } });

    const reading = await makeBody(daemon).fetchSpeechSway();

    expect(reading).toEqual({
      ok: false,
      error: 'the daemon state has no speech_body_sway setting',
    });
  });

  it("returns the daemon's reason when it refuses a command", async () => {
    const daemon = await startFakeDaemon(400, {
      ok: false,
      error: 'Robot is PAUSED; resume required before speaking',
    });

    const result = await makeBody(daemon).say('Bonjour.');

    expect(result).toEqual({
      ok: false,
      error: 'Robot is PAUSED; resume required before speaking',
    });
  });

  it('returns the HTTP status of a refusal without a reason', async () => {
    const daemon = await startFakeDaemon(500, null);

    const result = await makeBody(daemon).turnLedsOff();

    expect(result).toEqual({ ok: false, error: 'HTTP 500' });
  });

  it('says which daemon did not answer', async () => {
    const daemon = await startFakeDaemon(200, { ok: true });
    await new Promise<void>((resolve) => {
      runningDaemons.splice(0).forEach((server) => {
        server.close(() => {
          resolve();
        });
      });
    });

    const result = await makeBody(daemon).turnLedsOff();

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(
      `the robot's daemon at ${daemon.url} did not answer`,
    );
  });
});
