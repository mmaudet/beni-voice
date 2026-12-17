import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeFakeHttpServers,
  type FakeHttpServer,
  startFakeHttpServer,
} from '../adapters/fake-http-server.ts';
import { type ForecastStep, HOUR_MS } from './met-norway-answers.ts';
import { type ForecastPlace, MetNorway, USER_AGENT } from './met-norway.ts';
import { makeCallLimits, type Reading } from './service-reading.ts';
import { makeForecastBody, makeHourlySteps } from './test-forecasts.ts';

const START = Date.parse('2026-12-17T04:30:00Z');
const LYON: ForecastPlace = { latitude: 45.749, longitude: 4.848, altitude: 173 };

/** The headers that MET Norway gives with a forecast: when it was made, and when it expires. */
function makeHeaders(lastModified: string, expires: string): Record<string, string> {
  return { 'Last-Modified': lastModified, Expires: expires };
}

const FIRST_HEADERS = makeHeaders('Thu, 17 Dec 2026 04:20:00 GMT', 'Thu, 17 Dec 2026 04:50:00 GMT');

/** A forecast of this many hours from 04:00, whose first temperature tells it from another. */
function makeBody(firstTemperature: number, hours = 6): unknown {
  return makeForecastBody(
    makeHourlySteps('2026-12-17T04:00:00Z', hours, (index) => ({
      temperature: firstTemperature + index,
    })),
  );
}

/** A fake MET Norway that answers every request with a forecast and the headers that go with it. */
function startForecastService(
  body: unknown = makeBody(1),
  headers: Record<string, string> = FIRST_HEADERS,
): Promise<FakeHttpServer> {
  return startFakeHttpServer({ status: 200, body, headers });
}

let cacheDirectory = '';

beforeEach(async () => {
  cacheDirectory = await mkdtemp(join(tmpdir(), 'met-norway-test-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeFakeHttpServers();
  await rm(cacheDirectory, { recursive: true, force: true });
});

/** A client of the fake service, whose clock is the one that the test sets. */
function makeClient(
  service: FakeHttpServer,
  clock: { now: number },
  directory = cacheDirectory,
): MetNorway {
  return new MetNorway({ url: service.url, cacheDirectory: directory, now: () => clock.now });
}

function fetchForecast(
  client: MetNorway,
  place: ForecastPlace = LYON,
  deadlineMs = 5_000,
): Promise<Reading<readonly ForecastStep[]>> {
  return client.fetchForecast(place, makeCallLimits(new AbortController().signal, deadlineMs));
}

/** The temperatures of the first steps that were read, which tell which forecast it was. */
function temperaturesOf(reading: Reading<readonly ForecastStep[]>): (number | null)[] {
  if (!reading.ok) {
    throw new Error(`the forecast was refused: ${reading.error}`);
  }
  return reading.value.map((step) => step.temperature);
}

describe("asking MET Norway for a place's forecast", () => {
  it('goes to Locationforecast 2.0, with the coordinates and the altitude, and names beni-voice', async () => {
    const service = await startForecastService();

    await fetchForecast(makeClient(service, { now: START }));

    const [request] = service.requests;
    const url = new URL(request?.route.replace(/^GET /, '') ?? '', 'http://fake');
    expect(request?.route).toMatch(/^GET \/weatherapi\/locationforecast\/2\.0\/complete\?/);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      lat: '45.749',
      lon: '4.848',
      altitude: '173',
    });
    expect(service.headers[0]).toMatchObject({ 'user-agent': USER_AGENT });
    expect(service.headers[0]?.['if-modified-since']).toBeUndefined();
  });

  it('names the project and its page, and no person, as MET Norway asks to be able to reach it', () => {
    expect(USER_AGENT).toBe('beni-voice/0.1.0 https://github.com/mmaudet/beni-voice');
  });

  it('gives the coordinates to four decimals at the most, as MET Norway refuses more', async () => {
    const service = await startForecastService();

    await fetchForecast(makeClient(service, { now: START }), {
      latitude: 45.74846123,
      longitude: -4.84671987,
      altitude: null,
    });

    const url = new URL(service.requests[0]?.route.replace(/^GET /, '') ?? '', 'http://fake');
    expect(url.searchParams.get('lat')).toBe('45.7485');
    expect(url.searchParams.get('lon')).toBe('-4.8467');
  });

  it.each([
    [172.6, '173'],
    [-258, '-258'],
    [0, '0'],
    [null, null],
  ])('gives an altitude of %s as %s, and none when the place has none', async (altitude, sent) => {
    const service = await startForecastService();

    await fetchForecast(makeClient(service, { now: START }), { ...LYON, altitude });

    const url = new URL(service.requests[0]?.route.replace(/^GET /, '') ?? '', 'http://fake');
    expect(url.searchParams.get('altitude')).toBe(sent);
  });

  it('gives the steps of the forecast that MET Norway answered', async () => {
    const service = await startForecastService(makeBody(7, 3));

    expect(temperaturesOf(await fetchForecast(makeClient(service, { now: START })))).toEqual([
      7, 8, 9,
    ]);
  });
});

describe('a forecast that is kept', () => {
  it('is not asked for again until three hours have passed, though MET Norway expires it in half an hour', async () => {
    const service = await startForecastService();
    const clock = { now: START };
    const client = makeClient(service, clock);

    await fetchForecast(client);
    clock.now = START + 3 * HOUR_MS - 1;
    const kept = await fetchForecast(client);

    expect(service.requests).toHaveLength(1);
    expect(temperaturesOf(kept)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('is kept until MET Norway expires it when that is later than three hours', async () => {
    const service = await startForecastService(
      makeBody(1),
      makeHeaders('Thu, 17 Dec 2026 04:20:00 GMT', 'Thu, 17 Dec 2026 12:00:00 GMT'),
    );
    const clock = { now: START };
    const client = makeClient(service, clock);

    await fetchForecast(client);
    clock.now = Date.parse('2026-12-17T11:59:59Z');
    await fetchForecast(client);
    expect(service.requests).toHaveLength(1);

    clock.now = Date.parse('2026-12-17T12:00:00Z');
    await fetchForecast(client);
    expect(service.requests).toHaveLength(2);
  });

  it('is kept for three hours when MET Norway says nothing of when it expires', async () => {
    const service = await startFakeHttpServer({ status: 200, body: makeBody(1) });
    const clock = { now: START };
    const client = makeClient(service, clock);

    await fetchForecast(client);
    clock.now = START + 3 * HOUR_MS - 1;
    await fetchForecast(client);
    expect(service.requests).toHaveLength(1);

    clock.now = START + 3 * HOUR_MS;
    await fetchForecast(client);
    expect(service.requests).toHaveLength(2);
  });

  it('is kept for the next session: a client that starts later finds it', async () => {
    const service = await startForecastService();

    await fetchForecast(makeClient(service, { now: START }));
    const later = await fetchForecast(makeClient(service, { now: START + HOUR_MS }));

    expect(service.requests).toHaveLength(1);
    expect(temperaturesOf(later)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('is kept apart from the forecast of another place, or of the same place at another altitude', async () => {
    const service = await startForecastService();
    const client = makeClient(service, { now: START });

    await fetchForecast(client, LYON);
    await fetchForecast(client, { ...LYON, latitude: 48.853, longitude: 2.349, altitude: 42 });
    await fetchForecast(client, { ...LYON, altitude: 450 });
    await fetchForecast(client, { ...LYON, altitude: null });
    await fetchForecast(client, LYON);

    expect(service.requests).toHaveLength(4);
  });

  it('is asked for again, with the Last-Modified it came with, once it expires', async () => {
    const service = await startForecastService();
    const clock = { now: START };
    const client = makeClient(service, clock);
    await fetchForecast(client);

    clock.now = START + 3 * HOUR_MS;
    service.changeAnswer({
      status: 304,
      body: null,
      headers: makeHeaders('Thu, 17 Dec 2026 04:20:00 GMT', 'Thu, 17 Dec 2026 07:55:00 GMT'),
    });
    const revalidated = await fetchForecast(client);

    expect(service.headers[1]?.['if-modified-since']).toBe('Thu, 17 Dec 2026 04:20:00 GMT');
    expect(service.headers[1]).toMatchObject({ 'user-agent': USER_AGENT });
    expect(temperaturesOf(revalidated)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('is kept again, for three hours more, when MET Norway answers that it has not changed', async () => {
    const service = await startForecastService();
    const clock = { now: START };
    const client = makeClient(service, clock);
    await fetchForecast(client);
    clock.now = START + 3 * HOUR_MS;
    service.changeAnswer({ status: 304, body: null, headers: FIRST_HEADERS });
    await fetchForecast(client);

    clock.now = START + 6 * HOUR_MS - 1;
    await fetchForecast(client);
    expect(service.requests).toHaveLength(2);

    clock.now = START + 6 * HOUR_MS;
    await fetchForecast(client);
    expect(service.requests).toHaveLength(3);
    expect(service.headers[2]?.['if-modified-since']).toBe('Thu, 17 Dec 2026 04:20:00 GMT');
  });

  it('is replaced by the one that MET Norway sends when it has changed, and asked for again with its Last-Modified', async () => {
    const service = await startForecastService();
    const clock = { now: START };
    const client = makeClient(service, clock);
    await fetchForecast(client);

    clock.now = START + 3 * HOUR_MS;
    service.changeAnswer({
      status: 200,
      body: makeBody(20),
      headers: makeHeaders('Thu, 17 Dec 2026 07:10:00 GMT', 'Thu, 17 Dec 2026 07:40:00 GMT'),
    });
    const changed = await fetchForecast(client);
    clock.now = START + 6 * HOUR_MS;
    await fetchForecast(client);

    expect(temperaturesOf(changed)).toEqual([20, 21, 22, 23, 24, 25]);
    expect(service.headers[2]?.['if-modified-since']).toBe('Thu, 17 Dec 2026 07:10:00 GMT');
  });

  it('is asked for without If-Modified-Since when MET Norway gave no Last-Modified', async () => {
    const service = await startFakeHttpServer({ status: 200, body: makeBody(1) });
    const clock = { now: START };
    const client = makeClient(service, clock);
    await fetchForecast(client);

    clock.now = START + 3 * HOUR_MS;
    await fetchForecast(client);

    expect(service.headers[1]?.['if-modified-since']).toBeUndefined();
  });

  it.each([
    ['is not JSON', '{"expiresAt": 1'],
    [
      'is not a forecast',
      JSON.stringify({
        expiresAt: START + 10 * HOUR_MS,
        lastModified: 'x',
        body: { not: 'a forecast' },
      }),
    ],
  ])('is asked for again, with no If-Modified-Since, when what is kept %s', async (_, text) => {
    const service = await startForecastService();
    await fetchForecast(makeClient(service, { now: START }));
    const [file] = await readdir(cacheDirectory);
    await writeFile(join(cacheDirectory, file ?? ''), text);

    const again = await fetchForecast(makeClient(service, { now: START + HOUR_MS }));

    expect(service.requests).toHaveLength(2);
    expect(service.headers[1]?.['if-modified-since']).toBeUndefined();
    expect(temperaturesOf(again)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('is not needed for the call to go on when it cannot be kept, which a note on stderr says', async () => {
    const note = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const service = await startForecastService();
    const blocker = join(cacheDirectory, 'blocker');
    await writeFile(blocker, 'a file where the folder should be');

    const forecast = await fetchForecast(
      makeClient(service, { now: START }, join(blocker, 'met-norway')),
    );

    expect(temperaturesOf(forecast)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(note).toHaveBeenCalledWith(expect.stringContaining('could not be kept on disk'));
  });
});

describe("a forecast that MET Norway doesn't give", () => {
  it.each([403, 404, 429, 500, 503])(
    'is told as HTTP %i, without what MET Norway said with it',
    async (status) => {
      const service = await startFakeHttpServer({
        status,
        body: { message: 'Too many requests from user-agent beni-voice, secret-detail' },
      });

      const forecast = await fetchForecast(makeClient(service, { now: START }));

      expect(forecast).toEqual({ ok: false, error: `MET Norway answered HTTP ${String(status)}.` });
    },
  );

  it('is not kept when MET Norway refuses', async () => {
    const service = await startFakeHttpServer({ status: 429, body: {} });

    await fetchForecast(makeClient(service, { now: START }));

    expect(await readdir(cacheDirectory)).toEqual([]);
  });

  it('is told, when the forecast that was kept is out of date and MET Norway fails, without serving the old one', async () => {
    const service = await startForecastService();
    const clock = { now: START };
    const client = makeClient(service, clock);
    await fetchForecast(client);

    clock.now = START + 3 * HOUR_MS;
    service.changeAnswer({ status: 503, body: {} });

    expect(await fetchForecast(client)).toEqual({
      ok: false,
      error: 'MET Norway answered HTTP 503.',
    });
  });

  it.each([
    [
      'an answer that is not JSON',
      { status: 200, bytes: new TextEncoder().encode('<html>'), contentType: 'text/html' },
    ],
    ['a JSON that is not a forecast', { status: 200, body: { hello: 'world' } }],
    ['a forecast with no step', { status: 200, body: { properties: { timeseries: [] } } }],
  ] as const)('is told when MET Norway gives %s', async (_, answer) => {
    const service = await startFakeHttpServer(answer);

    expect(await fetchForecast(makeClient(service, { now: START }))).toEqual({
      ok: false,
      error: 'MET Norway gave no forecast.',
    });
  });

  it('is told when MET Norway cannot be reached', async () => {
    const service = await startFakeHttpServer({ status: 200, body: makeBody(1) });
    await service.close();

    const forecast = await fetchForecast(makeClient(service, { now: START }));

    expect(!forecast.ok && forecast.error).toMatch(/^MET Norway did not answer: /);
  });

  it('is told when MET Norway is too slow for the limits of the call', async () => {
    const service = await startFakeHttpServer('no answer');

    const started = performance.now();
    const forecast = await fetchForecast(makeClient(service, { now: START }), LYON, 300);

    expect(!forecast.ok && forecast.error).toMatch(/^MET Norway did not answer: /);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('is given, with one note on stderr, when MET Norway answers HTTP 203 for a product it will stop serving', async () => {
    const note = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const service = await startFakeHttpServer({
      status: 203,
      body: makeBody(1),
      headers: FIRST_HEADERS,
    });
    const client = makeClient(service, { now: START });

    const forecast = await fetchForecast(client);
    await fetchForecast(client, { ...LYON, altitude: 450 });

    expect(temperaturesOf(forecast)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(service.requests).toHaveLength(2);
    expect(note).toHaveBeenCalledTimes(1);
    expect(note).toHaveBeenCalledWith(expect.stringContaining('HTTP 203'));
  });
});
