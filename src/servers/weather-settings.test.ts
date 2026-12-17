import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { LANGUAGE_ENV, TOOL_TIMEOUT_ENV } from '../server-env.ts';
import { defaultCacheDirectory } from './forecast-cache.ts';
import {
  CACHE_DIRECTORY_ENV,
  MET_NORWAY_URL_ENV,
  NOW_ENV,
  readWeatherSettings,
  type WeatherSettings,
} from './weather-settings.ts';

/** The settings that the weather server reads from this environment, which must be enough. */
function readSettings(env: Readonly<Record<string, string>>): WeatherSettings {
  const settings = readWeatherSettings(env);
  if (!settings.ok) {
    throw new Error(`the settings were refused: ${settings.error}`);
  }
  return settings.value;
}

const SESSION = { [LANGUAGE_ENV]: 'fr' };

describe('the settings of the weather server', () => {
  it("call MET Norway's own host, keep the forecasts in beni-voice's folder, and tell the time by default", () => {
    const settings = readSettings(SESSION);

    expect(new URL(settings.url).hostname).toBe('api.met.no');
    expect(settings.cacheDirectory).toBe(defaultCacheDirectory());
    expect(Math.abs(settings.now() - Date.now())).toBeLessThan(1_000);
  });

  it('call another host, keep the forecasts elsewhere and tell another time when the environment says so, as the tests do', () => {
    const settings = readSettings({
      ...SESSION,
      [MET_NORWAY_URL_ENV]: 'http://127.0.0.1:8080',
      [CACHE_DIRECTORY_ENV]: '/tmp/forecasts',
      [NOW_ENV]: '2026-12-17T04:30:00Z',
    });

    expect(settings.url).toBe('http://127.0.0.1:8080');
    expect(settings.cacheDirectory).toBe('/tmp/forecasts');
    const fixed = Date.parse('2026-12-17T04:30:00Z');
    expect([settings.now(), settings.now()]).toEqual([fixed, fixed]);
  });

  it('hold the language of the session and the deadline that every server of beni-voice reads', () => {
    const settings = readSettings({ [LANGUAGE_ENV]: 'en', [TOOL_TIMEOUT_ENV]: '5000' });

    expect(settings).toMatchObject({ language: 'en', deadlineMs: 4_500 });
  });

  it('need no key, as MET Norway takes none: the language of the session is enough', () => {
    expect(readWeatherSettings({ [LANGUAGE_ENV]: 'fr' }).ok).toBe(true);
  });

  it('hold the places of the committed list, which the server finds a place by name in', () => {
    const { places } = readSettings(SESSION);

    expect(places.length).toBeGreaterThan(30_000);
    expect(places.some((place) => place.name === 'Lyon' && place.country === 'FR')).toBe(true);
  });

  it('are refused without the language of the session, which the message of the weather server says', () => {
    const settings = readWeatherSettings({});

    expect(!settings.ok && settings.error).toMatch(
      /^The weather server needs the language of the session, fr or en, in /,
    );
  });

  it.each(['soon', '2026-13-45', 'yesterday'])(
    'are refused when the time that a test fixes is %j, which is not a time',
    (fixed) => {
      const settings = readWeatherSettings({ ...SESSION, [NOW_ENV]: fixed });

      expect(!settings.ok && settings.error).toBe(
        `${NOW_ENV} must be a time, such as 2026-12-17T04:30:00Z.`,
      );
    },
  );
});

describe('the settings of the weather server, when its list of places is not there to read', () => {
  let folder = '';

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it('are refused, and say why', async () => {
    folder = await mkdtemp(join(tmpdir(), 'weather-settings-test-'));

    const settings = readWeatherSettings(SESSION, join(folder, 'missing.tsv'));

    expect(!settings.ok && settings.error).toMatch(
      /^The weather server could not read its list of places: .*missing\.tsv/,
    );
  });

  it('are refused, with the line, when a line of the list is not a place', async () => {
    folder = await mkdtemp(join(tmpdir(), 'weather-settings-test-'));
    const path = join(folder, 'places.tsv');
    await writeFile(path, '# credit\nLyon\tlyon\n');

    const settings = readWeatherSettings(SESSION, path);

    expect(!settings.ok && settings.error).toBe(
      'The weather server could not read its list of places: line 2 of the list of places is not a place',
    );
  });
});
