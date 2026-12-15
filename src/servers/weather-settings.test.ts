import { describe, expect, it } from 'vitest';

import { API_KEY_ENV, TOOL_TIMEOUT_ENV } from '../server-env.ts';
import {
  GEOCODING_URL_ENV,
  readWeatherSettings,
  type WeatherSettings,
} from './weather-settings.ts';

const KEY = 'fake-open-meteo-key';

/** The settings that the weather server reads from this environment, which must be enough. */
function readSettings(env: Readonly<Record<string, string>>): WeatherSettings {
  const settings = readWeatherSettings(env);
  if (!settings.ok) {
    throw new Error(`the settings were refused: ${settings.error}`);
  }
  return settings.value;
}

describe('the settings of the weather server', () => {
  it('call the commercial geocoding of Open-Meteo, and never its free one, by default', () => {
    const { geocodingUrl } = readSettings({ [API_KEY_ENV]: KEY });

    // The free API is geocoding-api.open-meteo.com, for non-commercial use only.
    expect(new URL(geocodingUrl).hostname).toBe('customer-geocoding-api.open-meteo.com');
  });

  it('call another host when the environment says so, as the tests do', () => {
    const { geocodingUrl } = readSettings({
      [API_KEY_ENV]: KEY,
      [GEOCODING_URL_ENV]: 'http://127.0.0.1:8080',
    });

    expect(geocodingUrl).toBe('http://127.0.0.1:8080');
  });

  it('hold the key that beni-voice reads from the Keychain', () => {
    expect(readSettings({ [API_KEY_ENV]: KEY }).apiKey).toBe(KEY);
  });

  it.each([
    ['is not set', {}],
    ['is empty', { [API_KEY_ENV]: '' }],
  ])('are refused, and say where the key is read, when it %s', (_, env) => {
    const settings = readWeatherSettings(env);

    expect(!settings.ok && settings.error).toContain(API_KEY_ENV);
  });

  it.each([
    ['30000', 29_500],
    ['5000', 4_500],
    ['1000', 500],
    ['300', 100],
  ])('give the requests of a call less than its limit of %s ms: %i ms', (limit, deadlineMs) => {
    const settings = readSettings({ [API_KEY_ENV]: KEY, [TOOL_TIMEOUT_ENV]: limit });

    expect(settings.deadlineMs).toBe(deadlineMs);
  });

  it.each([
    ['is not set', undefined],
    ['is not a number', 'soon'],
    ['is not a whole number', '2.5'],
    ['is negative', '-1'],
    ['is empty', ''],
  ])('take the default limit of a call, 5 s, when it %s', (_, limit) => {
    const settings = readSettings({
      [API_KEY_ENV]: KEY,
      ...(limit === undefined ? {} : { [TOOL_TIMEOUT_ENV]: limit }),
    });

    expect(settings.deadlineMs).toBe(4_500);
  });
});
