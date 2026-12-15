import { fetchServiceAnswer, isSuccess, makeServiceUrl } from '../http.ts';
import {
  CURRENT_VARIABLES,
  DAILY_VARIABLES,
  type Forecast,
  type Place,
  readForecast,
  readPlace,
} from './open-meteo-answers.ts';

/** The host of Open-Meteo's commercial forecast, which takes the key. Its free API does not. */
export const COMMERCIAL_FORECAST_URL = 'https://customer-api.open-meteo.com';

/**
 * The host of Open-Meteo's commercial geocoding, by the rule that its URL takes the prefix
 * customer-. The free API is for non-commercial use only.
 */
export const COMMERCIAL_GEOCODING_URL = 'https://customer-geocoding-api.open-meteo.com';

/** What reading from Open-Meteo gave: a value, or why there is none, for the model to read. */
export type Reading<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

/** What one call of the tool holds all of its requests to. */
export interface CallLimits {
  /** Aborts when the client gives up on the call. */
  readonly signal: AbortSignal;
  /** When the call must be over, as performance.now() tells it. */
  readonly endsAt: number;
}

/** One of Open-Meteo's hosts: what a failure calls it, and where it is. */
interface Host {
  readonly name: string;
  readonly url: string;
}

export interface OpenMeteoSettings {
  readonly apiKey: string;
  readonly geocodingUrl: string;
  readonly forecastUrl: string;
}

/** Open-Meteo's commercial API, which takes the key as a parameter of each request. */
export class OpenMeteo {
  readonly #apiKey: string;
  readonly #geocoding: Host;
  readonly #forecast: Host;

  constructor(settings: OpenMeteoSettings) {
    this.#apiKey = settings.apiKey;
    this.#geocoding = { name: "Open-Meteo's geocoding", url: settings.geocodingUrl };
    this.#forecast = { name: "Open-Meteo's forecast", url: settings.forecastUrl };
  }

  /** The first place that has this name, named in the language, or why there is none. */
  async findPlace(name: string, language: string, limits: CallLimits): Promise<Reading<Place>> {
    const body = await this.#fetchJson(
      this.#geocoding,
      'v1/search',
      { name, count: '1', language, format: 'json' },
      limits,
    );
    if (!body.ok) {
      return body;
    }
    const place = readPlace(body.value);
    return place === null
      ? { ok: false, error: `No place named ${name} was found.` }
      : { ok: true, value: place };
  }

  /**
   * The current conditions of a place, and its forecast for this many days from today, in the
   * place's own time zone, which Open-Meteo asks for to give daily values. Or why there are none.
   */
  async findForecast(place: Place, days: number, limits: CallLimits): Promise<Reading<Forecast>> {
    const body = await this.#fetchJson(
      this.#forecast,
      'v1/forecast',
      {
        latitude: String(place.latitude),
        longitude: String(place.longitude),
        current: CURRENT_VARIABLES.join(','),
        daily: DAILY_VARIABLES.join(','),
        timezone: 'auto',
        forecast_days: String(days),
        temperature_unit: 'celsius',
        precipitation_unit: 'mm',
      },
      limits,
    );
    if (!body.ok) {
      return body;
    }
    const forecast = readForecast(body.value);
    return forecast === null
      ? { ok: false, error: 'Open-Meteo gave no forecast.' }
      : { ok: true, value: forecast };
  }

  /**
   * Asks one of the hosts, with the key, and reads its JSON answer. An error status is told without
   * what the host said with it, which may echo the key.
   */
  async #fetchJson(
    host: Host,
    path: string,
    query: Readonly<Record<string, string>>,
    limits: CallLimits,
  ): Promise<Reading<unknown>> {
    const url = makeServiceUrl(host.url, path);
    url.search = new URLSearchParams({ ...query, apikey: this.#apiKey }).toString();
    const answer = await fetchServiceAnswer(
      url,
      { method: 'GET' },
      {
        signal: limits.signal,
        timeoutMs: Math.max(0, Math.ceil(limits.endsAt - performance.now())),
        service: host.name,
      },
    );
    if (!answer.ok) {
      return answer;
    }
    if (!isSuccess(answer.status)) {
      return { ok: false, error: `${host.name} answered HTTP ${String(answer.status)}.` };
    }
    return answer.body === null
      ? { ok: false, error: `${host.name} did not answer with JSON.` }
      : { ok: true, value: answer.body };
  }
}
