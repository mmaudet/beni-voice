import { API_KEY_ENV, TOOL_TIMEOUT_ENV } from '../server-env.ts';
import {
  COMMERCIAL_FORECAST_URL,
  COMMERCIAL_GEOCODING_URL,
  type OpenMeteoSettings,
} from './open-meteo.ts';
import type { Reading } from './service-reading.ts';

/**
 * Where the weather server finds Open-Meteo's geocoding and forecast, if not at their commercial
 * hosts. Only the tests set them, to point the server at fake ones: beni-voice gives the server
 * its key and the limit of its calls, and nothing else.
 */
export const GEOCODING_URL_ENV = 'OPEN_METEO_GEOCODING_URL';
export const FORECAST_URL_ENV = 'OPEN_METEO_FORECAST_URL';

/** The limit that beni-voice's config gives a call of a tool, when the server is not told. */
const DEFAULT_TOOL_TIMEOUT_MS = 5_000;

/** What the server keeps of a call's limit, for its answer to reach the client in time. */
const ANSWER_MARGIN_MS = 500;

/** The least that the server gives Open-Meteo, whatever the limit leaves. */
const MIN_DEADLINE_MS = 100;

export interface WeatherSettings extends OpenMeteoSettings {
  /** How long all the requests of a call may take. */
  readonly deadlineMs: number;
}

/** The settings of the weather server, from its environment, or why it cannot start. */
export function readWeatherSettings(
  env: Readonly<Record<string, string | undefined>>,
): Reading<WeatherSettings> {
  const apiKey = env[API_KEY_ENV];
  if (apiKey === undefined || apiKey === '') {
    return {
      ok: false,
      error: `The weather server needs its API key in ${API_KEY_ENV}, which beni-voice sets from the Keychain.`,
    };
  }
  return {
    ok: true,
    value: {
      apiKey,
      // Seams for the tests, which point the server at fake hosts: beni-voice never sets them.
      geocodingUrl: env[GEOCODING_URL_ENV] ?? COMMERCIAL_GEOCODING_URL,
      forecastUrl: env[FORECAST_URL_ENV] ?? COMMERCIAL_FORECAST_URL,
      deadlineMs: computeDeadlineMs(env[TOOL_TIMEOUT_ENV]),
    },
  };
}

/**
 * How long all the requests of a call may take. The client holds a call to its limit, which runs
 * until it has the answer, so the deadline sits below it: a slow Open-Meteo then gives a tool
 * error that the model reads, where a call that outlasted the limit would be one that Beni
 * apologizes for.
 */
function computeDeadlineMs(limit: string | undefined): number {
  const parsed = limit === undefined ? DEFAULT_TOOL_TIMEOUT_MS : Number(limit);
  const limitMs = Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_TOOL_TIMEOUT_MS;
  return Math.max(limitMs - ANSWER_MARGIN_MS, MIN_DEADLINE_MS);
}
