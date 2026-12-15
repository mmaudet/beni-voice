import type { Stream } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, describe, expect, it } from 'vitest';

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
import type { ToolResult } from '../conversation/ports.ts';
import { API_KEY_ENV, TOOL_TIMEOUT_ENV } from '../server-env.ts';
import { FORECAST_URL_ENV, GEOCODING_URL_ENV } from './weather-settings.ts';

const WEATHER_SERVER = fileURLToPath(new URL('weather-server.ts', import.meta.url));

const KEY = 'fake-open-meteo-key';

const LYON = {
  name: 'Lyon',
  latitude: 45.74846,
  longitude: 4.84671,
  country: 'France',
  country_code: 'FR',
  admin1: 'Auvergne-Rhône-Alpes',
  timezone: 'Europe/Paris',
};

const FORECAST_OF_LYON = {
  latitude: 45.75,
  longitude: 4.85,
  timezone: 'Europe/Paris',
  current: { time: '2026-12-15T10:30', interval: 900, temperature_2m: 6.4, weather_code: 3 },
  daily: {
    time: ['2026-12-15', '2026-12-16'],
    weather_code: [3, 61],
    temperature_2m_max: [8.2, 7.1],
    temperature_2m_min: [2.1, 4.4],
    precipitation_probability_max: [10, null],
    precipitation_sum: [0, 4.6],
  },
};

afterEach(async () => {
  await closeToolServers();
  await closeFakeHttpServers();
});

const WEATHER_COMMAND = { name: 'open-meteo', command: process.execPath, args: [WEATHER_SERVER] };

/** Tries to start the weather server with this environment. */
function tryToStartTheServer(env: Readonly<Record<string, string>>): Promise<ToolServerStart> {
  return tryToStartToolServer({ ...WEATHER_COMMAND, env });
}

interface WeatherServer {
  readonly server: RunningToolServer;
  readonly geocoding: FakeHttpServer;
  readonly forecast: FakeHttpServer;
}

/**
 * Starts the weather server against two fake servers, in place of Open-Meteo's two hosts, with
 * more of the environment if the test needs it.
 */
async function startTheServer(
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<WeatherServer> {
  const geocoding = await startFakeHttpServer({ status: 200, body: { results: [LYON] } });
  const forecast = await startFakeHttpServer({ status: 200, body: FORECAST_OF_LYON });
  const server = await startToolServer({
    ...WEATHER_COMMAND,
    env: {
      [API_KEY_ENV]: KEY,
      [GEOCODING_URL_ENV]: geocoding.url,
      [FORECAST_URL_ENV]: forecast.url,
      ...extraEnv,
    },
  });
  return { server, geocoding, forecast };
}

/** What the tool returned to the model, which is JSON when it read the weather. */
function readReport(result: ToolResult): unknown {
  if (!result.ok) {
    throw new Error(`the call failed: ${result.error}`);
  }
  const report: unknown = JSON.parse(result.content);
  return report;
}

/** The query of the only request that a fake server received. */
function readQuery(fake: FakeHttpServer): Record<string, string> {
  const [request, ...others] = fake.requests;
  if (request === undefined || others.length > 0) {
    throw new Error(`expected one request, got ${String(fake.requests.length)}`);
  }
  const { searchParams } = new URL(request.route.replace(/^GET /, ''), 'http://localhost');
  return Object.fromEntries(searchParams);
}

/** What a stream says until it ends. */
function collectText(stream: Stream | null): Promise<string> {
  return new Promise((resolve) => {
    if (stream === null) {
      resolve('');
      return;
    }
    let text = '';
    stream.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
    });
    stream.on('end', () => {
      resolve(text);
    });
  });
}

/**
 * Starts the weather server against this host for both of Open-Meteo's, asks it for the weather of
 * Lyon, and returns all that it said: its answer on stdout and what it wrote on stderr. It uses a
 * client of its own, as beni-voice's keeps the server's stderr only while the server starts.
 */
async function callAndHearAll(host: FakeHttpServer): Promise<string> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [WEATHER_SERVER],
    env: { [API_KEY_ENV]: KEY, [GEOCODING_URL_ENV]: host.url, [FORECAST_URL_ENV]: host.url },
    stderr: 'pipe',
  });
  const stderr = collectText(transport.stderr);
  const client = new Client(
    { name: 'weather-server-test', version: '0.1.0' },
    { capabilities: {} },
  );
  let answer: unknown;
  try {
    await client.connect(transport, { timeout: 5_000 });
    answer = await client.callTool(
      { name: 'get_weather', arguments: { place: 'Lyon' } },
      { timeout: 5_000 },
    );
  } finally {
    await client.close();
  }
  return `${JSON.stringify(answer)}\n${await stderr}`;
}

/** A JSON answer that comes after this long, as a slow Open-Meteo gives it. */
function makeSlowAnswer(body: unknown, afterMs: number): FakeAnswer {
  return {
    status: 200,
    pieces: [{ afterMs, bytes: new TextEncoder().encode(JSON.stringify(body)) }],
    contentType: 'application/json',
  };
}

describe('the weather server', () => {
  it('lists get_weather, declared read-only, that takes a place, a number of days and a language', async () => {
    const { server } = await startTheServer();

    expect(server.tools).toHaveLength(1);
    expect(server.tools[0]).toMatchObject({ name: 'get_weather', readOnly: true });
    expect(server.tools[0]?.inputSchema).toMatchObject({
      type: 'object',
      properties: { place: {}, days: {}, language: {} },
      required: ['place'],
    });
  });

  it('does not start without its key, and says where it looks for it', async () => {
    const start = await tryToStartTheServer({});

    expect(start.ok).toBe(false);
    expect(!start.ok && start.error).toContain(API_KEY_ENV);
  });

  it('finds the place by its name, then reads its conditions and its forecast', async () => {
    const { server, geocoding, forecast } = await startTheServer();

    const result = await server.callTool('get_weather', { place: 'Lyon', language: 'fr' });

    expect(readReport(result)).toEqual({
      place: { name: 'Lyon', country: 'France' },
      current: { temperature_2m: 6.4, weather_code: 3 },
      days: [
        {
          date: '2026-12-15',
          weather_code: 3,
          temperature_2m_max: 8.2,
          temperature_2m_min: 2.1,
          precipitation_probability_max: 10,
          precipitation_sum: 0,
        },
        {
          date: '2026-12-16',
          weather_code: 61,
          temperature_2m_max: 7.1,
          temperature_2m_min: 4.4,
          precipitation_probability_max: null,
          precipitation_sum: 4.6,
        },
      ],
    });
    expect(readQuery(geocoding)).toMatchObject({ name: 'Lyon', language: 'fr' });
    expect(readQuery(forecast)).toMatchObject({
      latitude: '45.74846',
      longitude: '4.84671',
      timezone: 'auto',
    });
  });

  it('reads as many days as it is asked for', async () => {
    const { server, forecast } = await startTheServer();

    await server.callTool('get_weather', { place: 'Lyon', days: 3 });

    expect(readQuery(forecast)).toMatchObject({ forecast_days: '3' });
  });

  it('reads today, with the place named in English, when it is not told otherwise', async () => {
    const { server, geocoding, forecast } = await startTheServer();

    await server.callTool('get_weather', { place: 'Lyon' });

    expect(readQuery(forecast)).toMatchObject({ forecast_days: '1' });
    expect(readQuery(geocoding)).toMatchObject({ language: 'en' });
  });

  it('asks for the units that its description tells the model', async () => {
    const { server, forecast } = await startTheServer();

    await server.callTool('get_weather', { place: 'Lyon' });

    expect(readQuery(forecast)).toMatchObject({
      temperature_unit: 'celsius',
      precipitation_unit: 'mm',
    });
  });

  it('gives a null for a value that Open-Meteo does not give, and not a missing one', async () => {
    const { server, forecast } = await startTheServer();
    forecast.changeAnswer({
      status: 200,
      body: {
        ...FORECAST_OF_LYON,
        current: { temperature_2m: 6.4 },
        daily: { time: ['2026-12-15'], weather_code: [3] },
      },
    });

    const report = readReport(await server.callTool('get_weather', { place: 'Lyon' }));

    expect(report).toMatchObject({
      current: { temperature_2m: 6.4, weather_code: null },
      days: [{ date: '2026-12-15', weather_code: 3, precipitation_sum: null }],
    });
  });

  it('sends its key to both hosts of Open-Meteo, and never returns it', async () => {
    const { server, geocoding, forecast } = await startTheServer();

    const result = await server.callTool('get_weather', { place: 'Lyon' });

    expect(readQuery(geocoding)).toMatchObject({ apikey: KEY });
    expect(readQuery(forecast)).toMatchObject({ apikey: KEY });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});

describe('the weather server, when it cannot read the weather', () => {
  it.each([
    ['without results', {}],
    ['with no result', { results: [] }],
  ])('tells that no place has the name, when Open-Meteo answers %s', async (_, body) => {
    const { server, geocoding, forecast } = await startTheServer();
    geocoding.changeAnswer({ status: 200, body });

    expect(await server.callTool('get_weather', { place: 'Nowhereville' })).toEqual({
      ok: true,
      content: 'Error: No place named Nowhereville was found.',
    });
    expect(forecast.requests).toEqual([]);
  });

  it('tells that the forecast holds nothing to read', async () => {
    const { server, forecast } = await startTheServer();
    forecast.changeAnswer({ status: 200, body: {} });

    expect(await server.callTool('get_weather', { place: 'Lyon' })).toEqual({
      ok: true,
      content: 'Error: Open-Meteo gave no forecast.',
    });
  });

  it('tells the status that a host answers with, and not what it said with it', async () => {
    const { server, geocoding } = await startTheServer();
    geocoding.changeAnswer({ status: 401, body: { error: true, reason: 'Unknown key' } });

    expect(await server.callTool('get_weather', { place: 'Lyon' })).toEqual({
      ok: true,
      content: "Error: Open-Meteo's geocoding answered HTTP 401.",
    });
  });

  it('tells that the forecast failed when its host answers with an error', async () => {
    const { server, forecast } = await startTheServer();
    forecast.changeAnswer({ status: 500, body: { error: true, reason: 'Internal error' } });

    expect(await server.callTool('get_weather', { place: 'Lyon' })).toEqual({
      ok: true,
      content: "Error: Open-Meteo's forecast answered HTTP 500.",
    });
  });

  it('tells that a host answered something other than JSON', async () => {
    const { server, geocoding } = await startTheServer();
    geocoding.changeAnswer({
      status: 200,
      bytes: new TextEncoder().encode('<html>Bad gateway</html>'),
      contentType: 'text/html',
    });

    expect(await server.callTool('get_weather', { place: 'Lyon' })).toEqual({
      ok: true,
      content: "Error: Open-Meteo's geocoding did not answer with JSON.",
    });
  });

  it('tells that a host is not there to answer', async () => {
    const { server, forecast } = await startTheServer();
    await forecast.close();

    const result = await server.callTool('get_weather', { place: 'Lyon' });

    expect(result.ok && result.content).toMatch(/^Error: Open-Meteo's forecast did not answer: /);
  });

  it.each([
    ['no place', {}, 'place must be the name of a place.'],
    ['a blank place', { place: '  ' }, 'place must be the name of a place.'],
    ['no day', { place: 'Lyon', days: 0 }, 'days must be a whole number from 1 to 7.'],
    ['eight days', { place: 'Lyon', days: 8 }, 'days must be a whole number from 1 to 7.'],
    [
      'two days and a half',
      { place: 'Lyon', days: 2.5 },
      'days must be a whole number from 1 to 7.',
    ],
    ['days as a text', { place: 'Lyon', days: '3' }, 'days must be a whole number from 1 to 7.'],
    ['German', { place: 'Lyon', language: 'de' }, 'language must be fr or en.'],
  ])('refuses %s, and asks Open-Meteo nothing', async (_, args, error) => {
    const { server, geocoding } = await startTheServer();

    expect(await server.callTool('get_weather', args)).toEqual({
      ok: true,
      content: `Error: ${error}`,
    });
    expect(geocoding.requests).toEqual([]);
  });

  it('takes a null for an argument that it is not given', async () => {
    const { server, geocoding, forecast } = await startTheServer();

    await server.callTool('get_weather', { place: 'Lyon', days: null, language: null });

    expect(readQuery(forecast)).toMatchObject({ forecast_days: '1' });
    expect(readQuery(geocoding)).toMatchObject({ language: 'en' });
  });

  it('gives up on Open-Meteo before the limit of the call, so that the model reads why', async () => {
    const { server, geocoding } = await startTheServer({ [TOOL_TIMEOUT_ENV]: '1000' });
    geocoding.changeAnswer('no answer');

    const result = await server.callTool('get_weather', { place: 'Lyon' }, { timeoutMs: 1_000 });

    expect(result.ok && result.content).toMatch(/^Error: Open-Meteo's geocoding did not answer: /);
  });

  it('holds both requests to one deadline, not each to its own', async () => {
    const { server, geocoding, forecast } = await startTheServer({ [TOOL_TIMEOUT_ENV]: '2000' });
    // The deadline is 1.5 s. Each host answers within it, and the two together do not, each by half
    // a second, so that a busy machine does not make the geocoding the one that runs late.
    geocoding.changeAnswer(makeSlowAnswer({ results: [LYON] }, 1_000));
    forecast.changeAnswer(makeSlowAnswer(FORECAST_OF_LYON, 1_000));

    const result = await server.callTool('get_weather', { place: 'Lyon' }, { timeoutMs: 2_000 });

    expect(result.ok && result.content).toMatch(/^Error: Open-Meteo's forecast did not answer: /);
  });
});

describe('the weather server, with its key', () => {
  it('says nothing of it when Open-Meteo answers with an error that echoes it', async () => {
    const host = await startFakeHttpServer({
      status: 401,
      body: { error: true, reason: `Unknown key ${KEY}` },
    });

    const said = await callAndHearAll(host);

    expect(said).toContain('answered HTTP 401');
    expect(said).not.toContain(KEY);
  });

  it('says nothing of it when Open-Meteo cannot be reached', async () => {
    const host = await startFakeHttpServer({ status: 200, body: {} });
    await host.close();

    const said = await callAndHearAll(host);

    expect(said).toContain('did not answer');
    expect(said).not.toContain(KEY);
  });
});
