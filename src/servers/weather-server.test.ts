import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  closeFakeHttpServers,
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
import { GEOCODING_URL_ENV } from './weather-settings.ts';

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
}

/**
 * Starts the weather server against a fake server, in place of Open-Meteo's geocoding host, with
 * more of the environment if the test needs it.
 */
async function startTheServer(
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<WeatherServer> {
  const geocoding = await startFakeHttpServer({ status: 200, body: { results: [LYON] } });
  const server = await startToolServer({
    ...WEATHER_COMMAND,
    env: { [API_KEY_ENV]: KEY, [GEOCODING_URL_ENV]: geocoding.url, ...extraEnv },
  });
  return { server, geocoding };
}

/** What the tool returned to the model, which is JSON when it found the place. */
function readReport(result: ToolResult): unknown {
  if (!result.ok) {
    throw new Error(`the call failed: ${result.error}`);
  }
  const report: unknown = JSON.parse(result.content);
  return report;
}

/** The query of the only request that a fake server received. */
function readQuery(fake: FakeHttpServer): URLSearchParams {
  const [request, ...others] = fake.requests;
  if (request === undefined || others.length > 0) {
    throw new Error(`expected one request, got ${String(fake.requests.length)}`);
  }
  return new URL(request.route.replace(/^GET /, ''), 'http://localhost').searchParams;
}

describe('the weather server', () => {
  it('lists get_weather, declared read-only, that takes a place and a language', async () => {
    const { server } = await startTheServer();

    expect(server.tools).toHaveLength(1);
    expect(server.tools[0]).toMatchObject({ name: 'get_weather', readOnly: true });
    expect(server.tools[0]?.inputSchema).toMatchObject({
      type: 'object',
      properties: { place: {}, language: {} },
      required: ['place'],
    });
  });

  it('does not start without its key, and says where it looks for it', async () => {
    const start = await tryToStartTheServer({});

    expect(start.ok).toBe(false);
    expect(!start.ok && start.error).toContain(API_KEY_ENV);
  });

  it('finds the place by its name, and returns it with its country', async () => {
    const { server, geocoding } = await startTheServer();

    const result = await server.callTool('get_weather', { place: 'Lyon', language: 'fr' });

    expect(readReport(result)).toEqual({ place: { name: 'Lyon', country: 'France' } });
    expect(readQuery(geocoding).get('name')).toBe('Lyon');
    expect(readQuery(geocoding).get('language')).toBe('fr');
  });

  it('names the place in English when it is not told otherwise', async () => {
    const { server, geocoding } = await startTheServer();

    await server.callTool('get_weather', { place: 'Lyon' });

    expect(readQuery(geocoding).get('language')).toBe('en');
  });

  it('sends its key to Open-Meteo, and never returns it', async () => {
    const { server, geocoding } = await startTheServer();

    const result = await server.callTool('get_weather', { place: 'Lyon' });

    expect(readQuery(geocoding).get('apikey')).toBe(KEY);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});

describe('the weather server, when it cannot find the place', () => {
  it.each([
    ['without results', {}],
    ['with no result', { results: [] }],
  ])('tells that no place has the name, when Open-Meteo answers %s', async (_, body) => {
    const { server, geocoding } = await startTheServer();
    geocoding.changeAnswer({ status: 200, body });

    expect(await server.callTool('get_weather', { place: 'Nowhereville' })).toEqual({
      ok: true,
      content: 'Error: No place named Nowhereville was found.',
    });
  });

  it.each([
    ['no place', {}, 'place must be the name of a place.'],
    ['a blank place', { place: '  ' }, 'place must be the name of a place.'],
    ['German', { place: 'Lyon', language: 'de' }, 'language must be fr or en.'],
  ])('refuses %s, and asks Open-Meteo nothing', async (_, args, error) => {
    const { server, geocoding } = await startTheServer();

    expect(await server.callTool('get_weather', args)).toEqual({
      ok: true,
      content: `Error: ${error}`,
    });
    expect(geocoding.requests).toEqual([]);
  });

  it('takes a null for the language that it is not given', async () => {
    const { server, geocoding } = await startTheServer();

    await server.callTool('get_weather', { place: 'Lyon', language: null });

    expect(readQuery(geocoding).get('language')).toBe('en');
  });

  it('gives up on Open-Meteo before the limit of the call, so that the model reads why', async () => {
    const { server, geocoding } = await startTheServer({ [TOOL_TIMEOUT_ENV]: '1000' });
    geocoding.changeAnswer('no answer');

    const result = await server.callTool('get_weather', { place: 'Lyon' }, { timeoutMs: 1_000 });

    expect(result.ok && result.content).toMatch(/^Error: Open-Meteo's geocoding did not answer: /);
  });
});
