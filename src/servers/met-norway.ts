import { isSuccess, makeServiceUrl } from '../http.ts';
import { formatCoordinate } from './coordinates.ts';
import { type CachedForecast, readCachedForecast, writeCachedForecast } from './forecast-cache.ts';
import { type ForecastStep, HOUR_MS, readSteps } from './met-norway-answers.ts';
import { type CallLimits, fetchServiceReply, type Reading } from './service-reading.ts';

/** MET Norway's API, which takes no key. */
export const MET_NORWAY_URL = 'https://api.met.no';

/**
 * Names beni-voice to MET Norway, which refuses a request that does not say who sends it, and asks
 * for a way to reach whoever does. It holds no email: the address of the project is the contact.
 */
export const USER_AGENT = 'beni-voice/0.1.0 https://github.com/mmaudet/beni-voice';

/** The forecast that has the most to say: the six-hour extremes of its later days are in it. */
const FORECAST_PATH = 'weatherapi/locationforecast/2.0/complete';

/** What the service goes by in a failure that the model reads. */
const SERVICE = 'MET Norway';

/**
 * How long a forecast is kept at the least. MET Norway's Expires gives about half an hour, which is
 * the wait that it asks for between identical requests in the Nordic area; it asks three hours of
 * the rest of the world, which beni-voice does not tell from the Nordic area, so it waits as long
 * everywhere.
 */
const MIN_KEEP_MS = 3 * HOUR_MS;

/** The decimals of a coordinate that MET Norway takes: it refuses a request that gives more. */
const COORDINATE_DECIMALS = 4;

export interface MetNorwaySettings {
  /** Where MET Norway's API is, if not at its own host: a test points it at a fake one. */
  readonly url: string;
  /** The folder where the forecasts are kept. */
  readonly cacheDirectory: string;
  /** The time it is, in milliseconds since the epoch: the tests fix it. */
  readonly now: () => number;
}

/** A place that a forecast is asked for. */
export interface ForecastPlace {
  readonly latitude: number;
  readonly longitude: number;
  /** In whole metres above sea level, or null when it is not known. */
  readonly altitude: number | null;
}

/** A forecast kept on disk, as it was kept and as the model reads it. */
interface KeptForecast {
  readonly forecast: CachedForecast;
  readonly steps: readonly ForecastStep[];
}

/** MET Norway's Locationforecast 2.0, which asks that each request names its sender. */
export class MetNorway {
  readonly #settings: MetNorwaySettings;
  #warnedOfDeprecation = false;

  constructor(settings: MetNorwaySettings) {
    this.#settings = settings;
  }

  /**
   * The forecast of a place, from the disk while MET Norway lets it be kept, else from MET Norway:
   * a forecast that is kept past its expiry is asked for with the Last-Modified it came with, so
   * that MET Norway answers that it has not changed rather than send it again. Or why there is
   * none.
   */
  async fetchForecast(
    place: ForecastPlace,
    limits: CallLimits,
  ): Promise<Reading<readonly ForecastStep[]>> {
    const query = makeQuery(place);
    const key = makeKey(query);
    const kept = await this.#readKept(key);
    const now = this.#settings.now();
    if (kept !== null && now < kept.forecast.expiresAt) {
      return { ok: true, value: kept.steps };
    }
    const url = makeServiceUrl(this.#settings.url, FORECAST_PATH);
    url.search = makeSearch(query).toString();
    const lastModified = kept?.forecast.lastModified ?? null;
    const reply = await fetchServiceReply(
      url,
      {
        method: 'GET',
        headers: {
          'User-Agent': USER_AGENT,
          ...(lastModified === null ? {} : { 'If-Modified-Since': lastModified }),
        },
      },
      SERVICE,
      limits,
    );
    if (!reply.ok) {
      return reply;
    }
    const { status, headers, body } = reply.value;
    const expiresAt = Math.max(readExpiry(headers) ?? now, now + MIN_KEEP_MS);
    if (status === 304 && kept !== null) {
      await this.#keep(key, { ...kept.forecast, expiresAt });
      return { ok: true, value: kept.steps };
    }
    if (!isSuccess(status)) {
      return { ok: false, error: `${SERVICE} answered HTTP ${String(status)}.` };
    }
    this.#warnIfDeprecated(status);
    const steps = readSteps(body);
    if (steps === null) {
      return { ok: false, error: `${SERVICE} gave no forecast.` };
    }
    await this.#keep(key, { expiresAt, lastModified: headers.get('last-modified'), body });
    return { ok: true, value: steps };
  }

  /** The forecast kept under a key, if it is one that can be read. */
  async #readKept(key: string): Promise<KeptForecast | null> {
    const forecast = await readCachedForecast(this.#settings.cacheDirectory, key);
    const steps = forecast === null ? null : readSteps(forecast.body);
    return forecast === null || steps === null ? null : { forecast, steps };
  }

  /** Keeps a forecast, and says on stderr if it could not be kept: the call goes on without. */
  async #keep(key: string, forecast: CachedForecast): Promise<void> {
    const failure = await writeCachedForecast(this.#settings.cacheDirectory, key, forecast);
    if (failure !== null) {
      process.stderr.write(`The forecast could not be kept on disk: ${failure}\n`);
    }
  }

  /** MET Norway answers HTTP 203 for a product that it is about to stop serving. */
  #warnIfDeprecated(status: number): void {
    if (status === 203 && !this.#warnedOfDeprecation) {
      this.#warnedOfDeprecation = true;
      process.stderr.write(
        `${SERVICE} answered HTTP 203: the forecast that beni-voice reads is deprecated.\n`,
      );
    }
  }
}

/** When MET Norway says that its answer expires, in milliseconds since the epoch, or null. */
function readExpiry(headers: Headers): number | null {
  const expires = Date.parse(headers.get('expires') ?? '');
  return Number.isNaN(expires) ? null : expires;
}

/** What a request says of the place: its coordinates and, when it is known, its height. */
interface ForecastQuery {
  readonly lat: string;
  readonly lon: string;
  readonly altitude: string | null;
}

/** The query of a request: coordinates to the decimals that MET Norway takes, and the height. */
function makeQuery(place: ForecastPlace): ForecastQuery {
  return {
    lat: formatCoordinate(place.latitude, COORDINATE_DECIMALS),
    lon: formatCoordinate(place.longitude, COORDINATE_DECIMALS),
    altitude: place.altitude === null ? null : String(Math.round(place.altitude)),
  };
}

function makeSearch(query: ForecastQuery): URLSearchParams {
  return new URLSearchParams({
    lat: query.lat,
    lon: query.lon,
    ...(query.altitude === null ? {} : { altitude: query.altitude }),
  });
}

/** The name that the forecast of a request is kept under: two identical requests share it. */
function makeKey(query: ForecastQuery): string {
  return `complete_${query.lat}_${query.lon}_${query.altitude ?? 'x'}`;
}
