import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  closeFakeHttpServers,
  type FakeAnswer,
  type FakeHttpServer,
  startFakeHttpServer,
} from '../adapters/fake-http-server.ts';
import type { RunningToolServer, ToolServerStart } from '../adapters/mcp-tool-server.ts';
import {
  closeToolServers,
  startToolServer,
  tryToStartToolServer,
} from '../adapters/test-tool-servers.ts';
import { LANGUAGE_ENV, TOOL_TIMEOUT_ENV } from '../server-env.ts';
import { HOUR_MS } from './met-norway-answers.ts';
import { USER_AGENT } from './met-norway.ts';
import { type ListedPlace, readPlaceList } from './place-list.ts';
import { findPlace } from './place-lookup.ts';
import { makeForecastBody, makeHourlySteps } from './test-forecasts.ts';
import { readReport, readRequest } from './test-tool-calls.ts';
import { CACHE_DIRECTORY_ENV, MET_NORWAY_URL_ENV, NOW_ENV } from './weather-settings.ts';

const WEATHER_SERVER = fileURLToPath(new URL('weather-server.ts', import.meta.url));

const WEATHER_COMMAND = { name: 'met-norway', command: process.execPath, args: [WEATHER_SERVER] };

/** The time it is for the server, which does not pass: it is half past five in Lyon. */
const NOW = '2026-12-17T04:30:00Z';

/**
 * Thirty hours from 04:00 UTC, which is 05:00 in Lyon, where the temperature is the number of the
 * hour, it rains a fifth of a millimetre an hour from the tenth on, and the sky of the twelve hours
 * is partly cloudy until the 24th, and rainy after.
 */
const FORECAST_OF_LYON = makeForecastBody(
  makeHourlySteps('2026-12-17T04:00:00Z', 30, (index) => ({
    temperature: index,
    hour: { symbol: index < 10 ? 'cloudy_day' : 'lightrain_day', rain: index < 10 ? 0 : 0.2 },
    twelve: index < 24 ? 'partlycloudy_day' : 'rain',
  })),
);

const FIRST_HEADERS = {
  'Last-Modified': 'Thu, 17 Dec 2026 04:20:00 GMT',
  Expires: 'Thu, 17 Dec 2026 04:50:00 GMT',
};

let cacheDirectory = '';

beforeEach(async () => {
  cacheDirectory = await mkdtemp(join(tmpdir(), 'weather-server-test-'));
});

afterEach(async () => {
  await closeToolServers();
  await closeFakeHttpServers();
  await rm(cacheDirectory, { recursive: true, force: true });
});

/** A fake MET Norway, which answers with the forecast of Lyon unless a test gives it another. */
function startMetNorway(answer?: FakeAnswer): Promise<FakeHttpServer> {
  return startFakeHttpServer(
    answer ?? { status: 200, body: FORECAST_OF_LYON, headers: FIRST_HEADERS },
  );
}

interface ServerOptions {
  /** The language of the session, French unless a test says otherwise. */
  readonly language?: string;
  /** The time it is for the server. */
  readonly now?: string;
  /** More of the environment, or less if a test sets what is here to nothing. */
  readonly env?: Readonly<Record<string, string>>;
}

/** The environment of the weather server, against this fake MET Norway. */
function makeEnv(met: FakeHttpServer, options: ServerOptions): Readonly<Record<string, string>> {
  return {
    [LANGUAGE_ENV]: options.language ?? 'fr',
    [MET_NORWAY_URL_ENV]: met.url,
    [CACHE_DIRECTORY_ENV]: cacheDirectory,
    [NOW_ENV]: options.now ?? NOW,
    ...options.env,
  };
}

/** Starts the weather server against this fake MET Norway. */
function startTheServer(
  met: FakeHttpServer,
  options: ServerOptions = {},
): Promise<RunningToolServer> {
  return startToolServer({ ...WEATHER_COMMAND, env: makeEnv(met, options) });
}

/** Tries to start the weather server with exactly this environment. */
function tryToStartTheServer(env: Readonly<Record<string, string>>): Promise<ToolServerStart> {
  return tryToStartToolServer({ ...WEATHER_COMMAND, env });
}

/** The query that a fake MET Norway received, of the only request that it did. */
function readQuery(met: FakeHttpServer): Readonly<Record<string, string>> {
  return readRequest(met).query;
}

/** The text that a call gave, which is an error for the model to read when it starts with Error. */
async function callWeather(
  server: RunningToolServer,
  args: Readonly<Record<string, unknown>>,
  timeoutMs?: number,
): Promise<string> {
  const result = await server.callTool(
    'get_weather',
    args,
    timeoutMs === undefined ? undefined : { timeoutMs },
  );
  if (!result.ok) {
    throw new Error(`the call failed: ${result.error}`);
  }
  return result.content;
}

/** The most populous place of the committed list that meets a condition and that its name finds. */
function findListedPlace(condition: (place: ListedPlace) => boolean): ListedPlace {
  const places = readPlaceList();
  const place = places.find(
    (candidate) =>
      condition(candidate) && findPlace(places, candidate.name, candidate.country) === candidate,
  );
  if (place === undefined) {
    throw new Error('no place of the committed list meets the condition');
  }
  return place;
}

describe('the weather server', () => {
  it('lists get_weather, declared read-only, that takes a place, a country and a number of days, and no language', async () => {
    const server = await startTheServer(await startMetNorway());

    expect(server.tools).toHaveLength(1);
    expect(server.tools[0]).toMatchObject({ name: 'get_weather', readOnly: true });
    expect(server.tools[0]?.inputSchema).toMatchObject({
      type: 'object',
      properties: { place: {}, country: {}, days: {} },
      required: ['place'],
    });
    expect(server.tools[0]?.inputSchema).not.toHaveProperty('properties.language');
  });

  it('starts without a key, as MET Norway takes none', async () => {
    const met = await startMetNorway();

    const start = await tryToStartTheServer(makeEnv(met, {}));

    expect(start.ok).toBe(true);
  });

  it('does not start without the language of the session, and says where it looks for it', async () => {
    const met = await startMetNorway();

    const start = await tryToStartTheServer({ ...makeEnv(met, {}), [LANGUAGE_ENV]: '' });

    expect(start.ok).toBe(false);
    expect(!start.ok && start.error).toContain(LANGUAGE_ENV);
  });

  it('finds the place by its name, then reads its current conditions and the days of its forecast', async () => {
    const server = await startTheServer(await startMetNorway());

    const result = await server.callTool('get_weather', { place: 'Lyon', days: 2 });

    expect(readReport(result)).toEqual({
      place: { name: 'Lyon', country: 'France' },
      current: { temperature: 0, sky: 'cloudy' },
      days: [
        {
          date: '2026-12-17',
          sky: 'partlycloudy',
          temperature_min: 0,
          temperature_max: 18,
          rain_mm: 1.8,
        },
        {
          date: '2026-12-18',
          sky: 'rain',
          temperature_min: 19,
          temperature_max: 29,
          rain_mm: 2.2,
        },
      ],
    });
  });

  it('reads today alone when it is not told how many days', async () => {
    const server = await startTheServer(await startMetNorway());

    const report = readReport(await server.callTool('get_weather', { place: 'Lyon' }));

    expect(report).toMatchObject({ days: [{ date: '2026-12-17' }] });
    expect(report).not.toMatchObject({ days: [{}, {}] });
  });

  it('cuts the days where the days of the place are, and not at midnight UTC', async () => {
    const met = await startMetNorway({
      status: 200,
      body: makeForecastBody(
        makeHourlySteps('2026-12-17T12:00:00Z', 33, (index) => ({ temperature: index })),
      ),
    });
    const server = await startTheServer(met, { now: '2026-12-17T12:30:00Z' });

    const report = readReport(await server.callTool('get_weather', { place: 'Tokyo', days: 3 }));

    // Tokyo is nine hours ahead of UTC: its days start at 15:00 UTC.
    expect(report).toMatchObject({
      place: { name: 'Tokyo', country: 'Japon' },
      days: [
        { date: '2026-12-17', temperature_min: 0, temperature_max: 2 },
        { date: '2026-12-18', temperature_min: 3, temperature_max: 26 },
        { date: '2026-12-19', temperature_min: 27, temperature_max: 32 },
      ],
    });
  });

  it('gives a null for a value that MET Norway does not give, and not a missing one', async () => {
    const met = await startMetNorway({
      status: 200,
      body: makeForecastBody([{ time: '2026-12-17T04:00:00Z' }]),
    });
    const server = await startTheServer(met);

    const report = readReport(await server.callTool('get_weather', { place: 'Lyon' }));

    expect(report).toEqual({
      place: { name: 'Lyon', country: 'France' },
      current: { temperature: null, sky: null },
      days: [
        {
          date: '2026-12-17',
          sky: null,
          temperature_min: null,
          temperature_max: null,
          rain_mm: null,
        },
      ],
    });
  });
});

describe('the weather server, finding a place', () => {
  it.each([
    ['Lyon', 'in French and English', '45.749', '4.848', '173'],
    ['Londres', 'in French', '51.509', '-0.126', '25'],
    ['London', 'in English', '51.509', '-0.126', '25'],
    ['lyon', 'in lower case', '45.749', '4.848', '173'],
    ['LYON', 'in capitals', '45.749', '4.848', '173'],
    ['Saint-Étienne', 'with its accent and its hyphen', '45.434', '4.39', '529'],
    ['saint etienne', 'without its accent and its hyphen', '45.434', '4.39', '529'],
    ['Lyon, France', 'with its country', '45.749', '4.848', '173'],
  ])(
    'finds %s, written %s, and asks MET Norway for its coordinates and altitude',
    async (place, _, lat, lon, altitude) => {
      const met = await startMetNorway();
      const server = await startTheServer(met);

      await server.callTool('get_weather', { place });

      expect(readQuery(met)).toEqual({ lat, lon, altitude });
    },
  );

  it('takes the most populous place of the name when it is not told the country', async () => {
    const met = await startMetNorway();
    const server = await startTheServer(met);

    const report = readReport(await server.callTool('get_weather', { place: 'London' }));

    expect(report).toMatchObject({ place: { name: 'London', country: 'Royaume-Uni' } });
    expect(readQuery(met)).toMatchObject({ lat: '51.509', lon: '-0.126' });
  });

  it('takes the place of the country that it is told, if one has the name', async () => {
    const met = await startMetNorway();
    const server = await startTheServer(met);

    const report = readReport(
      await server.callTool('get_weather', { place: 'London', country: 'CA' }),
    );

    expect(report).toMatchObject({ place: { name: 'London', country: 'Canada' } });
    expect(readQuery(met)).toMatchObject({ lat: '42.983', lon: '-81.233', altitude: '252' });
  });

  it('takes a country in lower case, and none when it is left empty or null', async () => {
    const server = await startTheServer(await startMetNorway());

    const [canada, empty, none] = await Promise.all([
      callWeather(server, { place: 'London', country: 'ca' }),
      callWeather(server, { place: 'London', country: '' }),
      callWeather(server, { place: 'London', country: null, days: null }),
    ]);

    expect(canada).toContain('Canada');
    expect(empty).toContain('Royaume-Uni');
    expect(none).toContain('Royaume-Uni');
  });

  it.each([
    ['fr', 'Londres', 'Royaume-Uni'],
    ['en', 'Londres', 'United Kingdom'],
    ['fr', 'Tokyo', 'Japon'],
    ['en', 'Tokyo', 'Japan'],
  ])(
    'names the country in the language of the session, %s: %s is in %s',
    async (language, place, country) => {
      const server = await startTheServer(await startMetNorway(), { language });

      const report = readReport(await server.callTool('get_weather', { place }));

      expect(report).toMatchObject({ place: { country } });
    },
  );

  it('has no say from the model in the language: an argument that names one is ignored', async () => {
    const server = await startTheServer(await startMetNorway(), { language: 'fr' });

    const report = readReport(
      await server.callTool('get_weather', { place: 'Londres', language: 'en' }),
    );

    expect(report).toMatchObject({ place: { country: 'Royaume-Uni' } });
  });

  it('sends the altitude of a place below sea level as a negative number of metres', async () => {
    const below = findListedPlace((place) => place.altitude !== null && place.altitude < 0);
    const met = await startMetNorway();
    const server = await startTheServer(met);

    await server.callTool('get_weather', { place: below.name, country: below.country });

    expect(readQuery(met)).toEqual({
      lat: String(below.latitude),
      lon: String(below.longitude),
      altitude: String(below.altitude),
    });
  });

  it('sends no altitude for a place that GeoNames gives none', async () => {
    const unknown = findListedPlace((place) => place.altitude === null);
    const met = await startMetNorway();
    const server = await startTheServer(met);

    await server.callTool('get_weather', { place: unknown.name, country: unknown.country });

    expect(readQuery(met)).toEqual({
      lat: String(unknown.latitude),
      lon: String(unknown.longitude),
    });
  });

  it('tells that no place has the name, and asks MET Norway nothing', async () => {
    const met = await startMetNorway();
    const server = await startTheServer(met);

    expect(await callWeather(server, { place: 'Gotham' })).toBe(
      'Error: No place named Gotham was found. Only the places of over 15,000 people are known: try the nearest larger town.',
    );
    expect(met.requests).toEqual([]);
  });
});

describe('the weather server, asking MET Norway', () => {
  it('names beni-voice and its page in the User-Agent of each request, and no person', async () => {
    const met = await startMetNorway();
    const server = await startTheServer(met);

    await server.callTool('get_weather', { place: 'Lyon' });

    const userAgent = met.headers[0]?.['user-agent'];
    expect(userAgent).toBe(USER_AGENT);
    expect(userAgent).toContain('beni-voice');
    expect(userAgent).toContain('https://github.com/mmaudet/beni-voice');
    expect(userAgent).not.toContain('@');
  });

  it('goes to the complete forecast of Locationforecast 2.0, which takes no key', async () => {
    const met = await startMetNorway();
    const server = await startTheServer(met);

    await server.callTool('get_weather', { place: 'Lyon' });

    expect(readRequest(met).path).toBe('/weatherapi/locationforecast/2.0/complete');
    expect(met.headers[0]).not.toHaveProperty('authorization');
  });
});

describe('the weather server, keeping the forecasts', () => {
  it('asks MET Norway once for a place, and answers the next call from the disk', async () => {
    const met = await startMetNorway();
    const server = await startTheServer(met);

    const first = await callWeather(server, { place: 'Lyon', days: 2 });
    const second = await callWeather(server, { place: 'Lyon', days: 2 });

    expect(met.requests).toHaveLength(1);
    expect(second).toBe(first);
  });

  it('keeps the forecast for the sessions that follow, in the folder that it is given', async () => {
    const met = await startMetNorway();
    const first = await startTheServer(met);
    await first.callTool('get_weather', { place: 'Lyon' });
    await first.close();

    const next = await startTheServer(met, { now: '2026-12-17T05:30:00Z' });
    const report = readReport(await next.callTool('get_weather', { place: 'Lyon' }));

    expect(met.requests).toHaveLength(1);
    // The current conditions are those of the hour that it is, read from the forecast on disk.
    expect(report).toMatchObject({ current: { temperature: 1 } });
  });

  it('asks again with the Last-Modified of the forecast once it expires, and keeps it when MET Norway has no change', async () => {
    const met = await startMetNorway();
    const first = await startTheServer(met);
    await first.callTool('get_weather', { place: 'Lyon' });
    await first.close();
    met.changeAnswer({ status: 304, body: null, headers: FIRST_HEADERS });

    const later = await startTheServer(met, { now: '2026-12-17T07:30:00Z' });
    const report = readReport(await later.callTool('get_weather', { place: 'Lyon' }));

    expect(met.requests).toHaveLength(2);
    expect(met.headers[1]?.['if-modified-since']).toBe('Thu, 17 Dec 2026 04:20:00 GMT');
    expect(met.headers[1]?.['user-agent']).toBe(USER_AGENT);
    expect(report).toMatchObject({ current: { temperature: 3 } });
  });

  it('takes the forecast that MET Norway sends when it has changed', async () => {
    const met = await startMetNorway();
    const first = await startTheServer(met);
    await first.callTool('get_weather', { place: 'Lyon' });
    await first.close();
    met.changeAnswer({
      status: 200,
      body: makeForecastBody(
        makeHourlySteps('2026-12-17T04:00:00Z', 30, (index) => ({ temperature: 100 + index })),
      ),
      headers: {
        'Last-Modified': 'Thu, 17 Dec 2026 07:20:00 GMT',
        Expires: 'Thu, 17 Dec 2026 07:50:00 GMT',
      },
    });

    const later = await startTheServer(met, {
      now: new Date(Date.parse(NOW) + 3 * HOUR_MS).toISOString(),
    });
    const report = readReport(await later.callTool('get_weather', { place: 'Lyon' }));

    expect(met.headers[1]?.['if-modified-since']).toBe('Thu, 17 Dec 2026 04:20:00 GMT');
    expect(report).toMatchObject({ current: { temperature: 103 } });
  });

  it('keeps the forecast of each place apart', async () => {
    const met = await startMetNorway();
    const server = await startTheServer(met);

    await server.callTool('get_weather', { place: 'Lyon' });
    await server.callTool('get_weather', { place: 'Paris' });
    await server.callTool('get_weather', { place: 'Lyon' });

    expect(met.requests).toHaveLength(2);
  });
});

describe('the weather server, when it cannot read the weather', () => {
  it.each([403, 404, 429, 500, 503])(
    'tells the status that MET Norway answers with, %i, and not what it said with it',
    async (status) => {
      const met = await startMetNorway({
        status,
        body: { message: 'secret-detail of the refusal' },
      });
      const server = await startTheServer(met);

      expect(await callWeather(server, { place: 'Lyon' })).toBe(
        `Error: MET Norway answered HTTP ${String(status)}.`,
      );
    },
  );

  it.each([
    [
      'something other than JSON',
      {
        status: 200,
        bytes: new TextEncoder().encode('<html>Bad gateway</html>'),
        contentType: 'text/html',
      },
    ],
    ['JSON that is not a forecast', { status: 200, body: {} }],
    ['a forecast that holds no step', { status: 200, body: { properties: { timeseries: [] } } }],
  ] as const)('tells that MET Norway gave no forecast when it answers %s', async (_, answer) => {
    const server = await startTheServer(await startMetNorway(answer));

    expect(await callWeather(server, { place: 'Lyon' })).toBe(
      'Error: MET Norway gave no forecast.',
    );
  });

  it('does not keep what MET Norway refused, and asks again at the next call', async () => {
    const met = await startMetNorway({ status: 500, body: {} });
    const server = await startTheServer(met);
    await server.callTool('get_weather', { place: 'Lyon' });

    met.changeAnswer({ status: 200, body: FORECAST_OF_LYON });
    const report = readReport(await server.callTool('get_weather', { place: 'Lyon' }));

    expect(met.requests).toHaveLength(2);
    expect(report).toMatchObject({ place: { name: 'Lyon' } });
  });

  it('tells that MET Norway is not there to answer', async () => {
    const met = await startMetNorway();
    const server = await startTheServer(met);
    await met.close();

    expect(await callWeather(server, { place: 'Lyon' })).toMatch(
      /^Error: MET Norway did not answer: /,
    );
  });

  it('gives up on MET Norway before the limit of the call, so that the model reads why', async () => {
    const met = await startMetNorway('no answer');
    const server = await startTheServer(met, { env: { [TOOL_TIMEOUT_ENV]: '1000' } });

    const said = await callWeather(server, { place: 'Lyon' }, 1_000);

    expect(said).toMatch(/^Error: MET Norway did not answer: /);
  });

  it.each([
    ['no place', {}, 'place must be the name of a place.'],
    ['a blank place', { place: '  ' }, 'place must be the name of a place.'],
    ['a place that is not a text', { place: 7 }, 'place must be the name of a place.'],
    [
      'a place that is far too long',
      { place: 'x'.repeat(101) },
      'place must be the name of a place.',
    ],
    ['no day', { place: 'Lyon', days: 0 }, 'days must be a whole number from 1 to 7.'],
    ['eight days', { place: 'Lyon', days: 8 }, 'days must be a whole number from 1 to 7.'],
    [
      'two days and a half',
      { place: 'Lyon', days: 2.5 },
      'days must be a whole number from 1 to 7.',
    ],
    ['days as a text', { place: 'Lyon', days: '3' }, 'days must be a whole number from 1 to 7.'],
    [
      'the name of a country',
      { place: 'Lyon', country: 'France' },
      'country must be the two-letter ISO code of a country, such as FR.',
    ],
    [
      'a single letter for the country',
      { place: 'Lyon', country: 'F' },
      'country must be the two-letter ISO code of a country, such as FR.',
    ],
    [
      'a country that is not a text',
      { place: 'Lyon', country: 33 },
      'country must be the two-letter ISO code of a country, such as FR.',
    ],
  ])('refuses %s, and asks MET Norway nothing', async (_, args, error) => {
    const met = await startMetNorway();
    const server = await startTheServer(met);

    expect(await callWeather(server, args)).toBe(`Error: ${error}`);
    expect(met.requests).toEqual([]);
  });
});
