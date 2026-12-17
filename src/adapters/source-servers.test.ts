import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { type Source, SOURCES } from '../conversation/sources.ts';
import { API_KEY_ENV, LANGUAGE_ENV, TOOL_TIMEOUT_ENV } from '../server-env.ts';
import type { KeychainItem, KeychainSecret } from './keychain.ts';
import { type SourceServerSettings, startSourceServers } from './source-servers.ts';
import { closeToolServers, keepToolServers } from './test-tool-servers.ts';

const FAKE_SERVER = fileURLToPath(new URL('fake-mcp-server.ts', import.meta.url));

/** The fake server as an own server names it: by its path from src/servers, where those are. */
const FAKE_SCRIPT = '../adapters/fake-mcp-server.ts';

const FAKE_KEY = 'fake-open-meteo-key';

const WEATHER_ITEM: KeychainItem = { service: 'beni-voice', account: 'open-meteo.com' };

const STAAN_ITEM: KeychainItem = { service: 'beni-voice', account: 'staan.ai' };

afterEach(closeToolServers);

/** A source of Twake whose server starts with this command, in place of the launcher. */
function makeSourceStartedBy(source: Source, command: string, args: readonly string[]): Source {
  return { ...source, launch: { kind: 'twake', command, args, loginArgs: [] } };
}

/** The weather source, whose server is this script of src/servers in place of its own. */
function makeWeatherRunning(script: string): Source {
  return { ...SOURCES.weather, launch: { kind: 'own', script, keyAccount: 'open-meteo.com' } };
}

/** The web source, whose server is this script of src/servers in place of its own. */
function makeWebRunning(script: string): Source {
  return { ...SOURCES.web, launch: { kind: 'own', script, keyAccount: 'staan.ai' } };
}

/** Settings for sources that need no key: a key that is asked for is a mistake. */
const NEEDS_NO_KEY: SourceServerSettings = {
  callTimeoutMs: 5_000,
  language: 'fr',
  fetchKey: (): Promise<KeychainSecret> => Promise.reject(new Error('no key was expected')),
};

describe('the servers of the sources', () => {
  it('start a source that declares no key without reading the Keychain, and still tell its server its limit and the language', async () => {
    const keyless: Source = { ...SOURCES.weather, launch: { kind: 'own', script: FAKE_SCRIPT } };

    const servers = await startSourceServers([keyless], {
      ...NEEDS_NO_KEY,
      callTimeoutMs: 4_000,
      language: 'en',
    });
    keepToolServers(servers.started.values());
    const server = servers.started.get(keyless);

    expect(await server?.callTool('reads_the_environment', { name: API_KEY_ENV })).toEqual({
      ok: true,
      content: 'unset',
    });
    expect(await server?.callTool('reads_the_environment', { name: TOOL_TIMEOUT_ENV })).toEqual({
      ok: true,
      content: '4000',
    });
    expect(await server?.callTool('reads_the_environment', { name: LANGUAGE_ENV })).toEqual({
      ok: true,
      content: 'en',
    });
  });

  it('start for the sources that can, and say why the others cannot', async () => {
    const calendar = makeSourceStartedBy(SOURCES.calendar, process.execPath, [FAKE_SERVER]);
    const mail = makeSourceStartedBy(SOURCES.mail, process.execPath, [
      FAKE_SERVER,
      '--fail-at-start',
    ]);
    const chat = makeSourceStartedBy(SOURCES.chat, 'beni-voice-no-such-command', []);

    const servers = await startSourceServers([calendar, mail, chat], NEEDS_NO_KEY);
    keepToolServers(servers.started.values());

    expect([...servers.started.keys()]).toEqual([calendar]);
    expect(servers.started.get(calendar)?.name).toBe('twake-dav');
    expect([...servers.failures.keys()]).toEqual([mail, chat]);
    expect(servers.failures.get(mail)?.kind).toBe('start');
    expect(servers.failures.get(mail)?.reason).toContain('Not logged in. Run: mcp-twake-ai login');
    expect(servers.failures.get(chat)).toEqual({
      kind: 'start',
      reason: 'beni-voice-no-such-command is not installed',
    });
  });

  it('start the weather with its key in the environment, and not in the arguments', async () => {
    const weather = makeWeatherRunning(FAKE_SCRIPT);
    const asked: KeychainItem[] = [];
    const fetchKey = (item: KeychainItem): Promise<KeychainSecret> => {
      asked.push(item);
      return Promise.resolve({ ok: true, secret: FAKE_KEY });
    };

    const servers = await startSourceServers([weather], {
      callTimeoutMs: 4_000,
      language: 'fr',
      fetchKey,
    });
    keepToolServers(servers.started.values());
    const server = servers.started.get(weather);

    expect(asked).toEqual([WEATHER_ITEM]);
    expect(await server?.callTool('reads_the_environment', { name: API_KEY_ENV })).toEqual({
      ok: true,
      content: FAKE_KEY,
    });
    expect(JSON.stringify(await server?.callTool('reads_the_arguments', {}))).not.toContain(
      FAKE_KEY,
    );
  });

  it('tell the server of the weather how long its calls may take, as it answers before then', async () => {
    const weather = makeWeatherRunning(FAKE_SCRIPT);
    const fetchKey = (): Promise<KeychainSecret> => Promise.resolve({ ok: true, secret: FAKE_KEY });

    const servers = await startSourceServers([weather], {
      callTimeoutMs: 4_000,
      language: 'fr',
      fetchKey,
    });
    keepToolServers(servers.started.values());

    expect(
      await servers.started.get(weather)?.callTool('reads_the_environment', {
        name: TOOL_TIMEOUT_ENV,
      }),
    ).toEqual({ ok: true, content: '4000' });
  });

  it('tell the server of a source with a limit of its own how long its calls may take', async () => {
    const weather = { ...makeWeatherRunning(FAKE_SCRIPT), callTimeoutMs: 10_000 };
    const fetchKey = (): Promise<KeychainSecret> => Promise.resolve({ ok: true, secret: FAKE_KEY });

    const servers = await startSourceServers([weather], {
      callTimeoutMs: 4_000,
      language: 'fr',
      fetchKey,
    });
    keepToolServers(servers.started.values());

    expect(
      await servers.started.get(weather)?.callTool('reads_the_environment', {
        name: TOOL_TIMEOUT_ENV,
      }),
    ).toEqual({ ok: true, content: '10000' });
  });

  it('hold the calls of a source to the limit of the config, when it has none of its own', async () => {
    const calendar = makeSourceStartedBy(SOURCES.calendar, process.execPath, [FAKE_SERVER]);

    const servers = await startSourceServers([calendar], { ...NEEDS_NO_KEY, callTimeoutMs: 100 });
    keepToolServers(servers.started.values());

    expect(await servers.started.get(calendar)?.callTool('answers_late', {})).toEqual({
      ok: false,
      error: 'it did not answer within 0.1 s',
    });
  });

  it('hold the calls of a source to its own limit, when the config gives less', async () => {
    const calendar = {
      ...makeSourceStartedBy(SOURCES.calendar, process.execPath, [FAKE_SERVER]),
      callTimeoutMs: 5_000,
    };

    const servers = await startSourceServers([calendar], { ...NEEDS_NO_KEY, callTimeoutMs: 100 });
    keepToolServers(servers.started.values());

    expect(await servers.started.get(calendar)?.callTool('answers_late', {})).toEqual({
      ok: true,
      content: 'Answered late.',
    });
  });

  it.each(['fr', 'en'] as const)(
    'tell the server of the weather the language of a session in %s, which the model does not choose',
    async (language) => {
      const weather = makeWeatherRunning(FAKE_SCRIPT);
      const fetchKey = (): Promise<KeychainSecret> =>
        Promise.resolve({ ok: true, secret: FAKE_KEY });

      const servers = await startSourceServers([weather], {
        callTimeoutMs: 4_000,
        language,
        fetchKey,
      });
      keepToolServers(servers.started.values());

      expect(
        await servers.started.get(weather)?.callTool('reads_the_environment', {
          name: LANGUAGE_ENV,
        }),
      ).toEqual({ ok: true, content: language });
    },
  );

  it('start the script of the weather server, which lists its tool as only reading', async () => {
    const fetchKey = (): Promise<KeychainSecret> => Promise.resolve({ ok: true, secret: FAKE_KEY });

    const servers = await startSourceServers([SOURCES.weather], {
      callTimeoutMs: 5_000,
      language: 'fr',
      fetchKey,
    });
    keepToolServers(servers.started.values());

    expect(servers.started.get(SOURCES.weather)?.tools).toMatchObject([
      { name: 'get_weather', readOnly: true },
    ]);
  });

  it("start the web with Staan's key from the Keychain, and tell its server its own limit of 10 s", async () => {
    const web = makeWebRunning(FAKE_SCRIPT);
    const asked: KeychainItem[] = [];
    const fetchKey = (item: KeychainItem): Promise<KeychainSecret> => {
      asked.push(item);
      return Promise.resolve({ ok: true, secret: FAKE_KEY });
    };

    const servers = await startSourceServers([web], {
      callTimeoutMs: 4_000,
      language: 'fr',
      fetchKey,
    });
    keepToolServers(servers.started.values());
    const server = servers.started.get(web);

    expect(asked).toEqual([STAAN_ITEM]);
    expect(await server?.callTool('reads_the_environment', { name: API_KEY_ENV })).toEqual({
      ok: true,
      content: FAKE_KEY,
    });
    expect(await server?.callTool('reads_the_environment', { name: TOOL_TIMEOUT_ENV })).toEqual({
      ok: true,
      content: '10000',
    });
  });

  it('start the script of the web server, which lists its tool as only reading', async () => {
    const fetchKey = (): Promise<KeychainSecret> => Promise.resolve({ ok: true, secret: FAKE_KEY });

    const servers = await startSourceServers([SOURCES.web], {
      callTimeoutMs: 5_000,
      language: 'en',
      fetchKey,
    });
    keepToolServers(servers.started.values());

    expect(servers.started.get(SOURCES.web)?.tools).toMatchObject([
      { name: 'search_web', readOnly: true },
    ]);
  });

  it('leave out a source whose key cannot be read, without starting its server', async () => {
    const calendar = makeSourceStartedBy(SOURCES.calendar, process.execPath, [FAKE_SERVER]);
    // Its server would fail to start, and say so, were it started.
    const weather = makeWeatherRunning('no-such-script.ts');
    const fetchKey = (): Promise<KeychainSecret> =>
      Promise.resolve({ ok: false, error: 'the password is empty' });

    const servers = await startSourceServers([calendar, weather], {
      callTimeoutMs: 5_000,
      language: 'fr',
      fetchKey,
    });
    keepToolServers(servers.started.values());

    expect([...servers.started.keys()]).toEqual([calendar]);
    expect(servers.failures.get(weather)).toEqual({
      kind: 'key',
      item: WEATHER_ITEM,
      reason: 'the password is empty',
    });
  });
});
