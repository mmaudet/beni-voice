import {
  COMMERCIAL_FORECAST_URL,
  COMMERCIAL_GEOCODING_URL,
  type OpenMeteoSettings,
} from './open-meteo.ts';
import { readServerSettings, type ServerSettings } from './server-settings.ts';
import type { Reading } from './service-reading.ts';

/**
 * Where the weather server finds Open-Meteo's geocoding and forecast, if not at their commercial
 * hosts. Only the tests set them, to point the server at fake ones: beni-voice gives the server
 * its key and the limit of its calls, and nothing else.
 */
export const GEOCODING_URL_ENV = 'OPEN_METEO_GEOCODING_URL';
export const FORECAST_URL_ENV = 'OPEN_METEO_FORECAST_URL';

export interface WeatherSettings extends ServerSettings, OpenMeteoSettings {}

/** The settings of the weather server, from its environment, or why it cannot start. */
export function readWeatherSettings(
  env: Readonly<Record<string, string | undefined>>,
): Reading<WeatherSettings> {
  const server = readServerSettings(env, 'weather');
  if (!server.ok) {
    return server;
  }
  return {
    ok: true,
    value: {
      ...server.value,
      // Seams for the tests, which point the server at fake hosts: beni-voice never sets them.
      geocodingUrl: env[GEOCODING_URL_ENV] ?? COMMERCIAL_GEOCODING_URL,
      forecastUrl: env[FORECAST_URL_ENV] ?? COMMERCIAL_FORECAST_URL,
    },
  };
}
