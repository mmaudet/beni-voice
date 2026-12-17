import type { SessionLanguage } from '../conversation/language.ts';
import { describeError } from '../errors.ts';
import { defaultCacheDirectory } from './forecast-cache.ts';
import { MET_NORWAY_URL, type MetNorwaySettings } from './met-norway.ts';
import { type ListedPlace, PLACE_LIST_PATH, readPlaceList } from './place-list.ts';
import { type CallSettings, readCallSettings, readSessionLanguage } from './server-settings.ts';
import type { Reading } from './service-reading.ts';

/**
 * Where the weather server finds MET Norway and keeps its forecasts, and what time it is, if not at
 * their own. Only the tests set them, to point the server at a fake MET Norway, at a folder of
 * their own, and at a time that does not pass: beni-voice gives the server the language of the
 * session and the limit of its calls, and nothing else. MET Norway takes no key.
 */
export const MET_NORWAY_URL_ENV = 'MET_NORWAY_URL';
export const CACHE_DIRECTORY_ENV = 'MET_NORWAY_CACHE_DIR';
export const NOW_ENV = 'MET_NORWAY_NOW';

export interface WeatherSettings extends CallSettings, MetNorwaySettings {
  /** The language of the session, which the country of a place is named in. */
  readonly language: SessionLanguage;
  /** The places that a name is looked up in, which the server reads as it starts. */
  readonly places: readonly ListedPlace[];
}

/**
 * The settings of the weather server, from its environment and the list of places, or why it cannot
 * start. The list is the one that is committed, unless a test gives another.
 */
export function readWeatherSettings(
  env: Readonly<Record<string, string | undefined>>,
  listPath: string = PLACE_LIST_PATH,
): Reading<WeatherSettings> {
  const language = readSessionLanguage(env, 'weather');
  if (!language.ok) {
    return language;
  }
  const now = readClock(env[NOW_ENV]);
  if (!now.ok) {
    return now;
  }
  const places = readPlaces(listPath);
  if (!places.ok) {
    return places;
  }
  return {
    ok: true,
    value: {
      ...readCallSettings(env),
      language: language.value,
      places: places.value,
      // Seams for the tests: beni-voice never sets them.
      url: env[MET_NORWAY_URL_ENV] ?? MET_NORWAY_URL,
      cacheDirectory: env[CACHE_DIRECTORY_ENV] ?? defaultCacheDirectory(),
      now: now.value,
    },
  };
}

/** The clock of the server: the time it is, unless the environment fixes a time for a test. */
function readClock(fixed: string | undefined): Reading<() => number> {
  if (fixed === undefined || fixed === '') {
    return { ok: true, value: () => Date.now() };
  }
  const time = Date.parse(fixed);
  return Number.isNaN(time)
    ? { ok: false, error: `${NOW_ENV} must be a time, such as 2026-12-17T04:30:00Z.` }
    : { ok: true, value: () => time };
}

function readPlaces(path: string): Reading<readonly ListedPlace[]> {
  try {
    return { ok: true, value: readPlaceList(path) };
  } catch (error: unknown) {
    return {
      ok: false,
      error: `The weather server could not read its list of places: ${describeError(error)}`,
    };
  }
}
