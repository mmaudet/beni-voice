import { fetchServiceAnswer, makeServiceUrl } from '../http.ts';
import { type Place, readPlace } from './open-meteo-answers.ts';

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
}

/** Open-Meteo's commercial API, which takes the key as a parameter of each request. */
export class OpenMeteo {
  readonly #apiKey: string;
  readonly #geocoding: Host;

  constructor(settings: OpenMeteoSettings) {
    this.#apiKey = settings.apiKey;
    this.#geocoding = { name: "Open-Meteo's geocoding", url: settings.geocodingUrl };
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

  /** Asks one of the hosts, with the key, and reads its JSON answer. */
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
    return answer.ok ? { ok: true, value: answer.body } : answer;
  }
}
