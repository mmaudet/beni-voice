import { describe, expect, it } from 'vitest';

import { API_KEY_ENV, TOOL_TIMEOUT_ENV } from '../server-env.ts';
import {
  FORECAST_URL_ENV,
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
  it('call the commercial hosts of Open-Meteo, and never its free ones, by default', () => {
    const { geocodingUrl, forecastUrl } = readSettings({ [API_KEY_ENV]: KEY });

    // The free hosts are geocoding-api.open-meteo.com and api.open-meteo.com, for non-commercial
    // use only. The geocoding host follows the customer- prefix rule, and is not checked yet.
    expect(new URL(geocodingUrl).hostname).toBe('customer-geocoding-api.open-meteo.com');
    expect(new URL(forecastUrl).hostname).toBe('customer-api.open-meteo.com');
  });

  it('call other hosts when the environment says so, as the tests do', () => {
    const settings = readSettings({
      [API_KEY_ENV]: KEY,
      [GEOCODING_URL_ENV]: 'http://127.0.0.1:8080',
      [FORECAST_URL_ENV]: 'http://127.0.0.1:8081',
    });

    expect(settings.geocodingUrl).toBe('http://127.0.0.1:8080');
    expect(settings.forecastUrl).toBe('http://127.0.0.1:8081');
  });

  it('hold the key and the deadline that every server of beni-voice reads', () => {
    const settings = readSettings({ [API_KEY_ENV]: KEY, [TOOL_TIMEOUT_ENV]: '5000' });

    expect(settings).toMatchObject({ apiKey: KEY, deadlineMs: 4_500 });
  });

  it('are refused without the key, which the message of the weather server says', () => {
    const settings = readWeatherSettings({});

    expect(!settings.ok && settings.error).toMatch(/^The weather server needs its API key in /);
  });
});
