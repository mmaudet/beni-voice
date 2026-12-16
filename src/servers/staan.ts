import { makeServiceUrl } from '../http.ts';
import { type CallLimits, fetchServiceJson, type Reading } from './service-reading.ts';
import { readResults, type WebResult } from './staan-answers.ts';

/**
 * The base URL of Staan's API, as its documentation gives it at https://docs.staan.ai/introduction.
 */
export const STAAN_URL = 'https://api.staan.ai/v2';

/** The markets of Staan that Beni searches in, one for each language of its sessions. */
export type Market = 'fr-fr' | 'en-us';

/** The most excerpts of a page that Staan gives, and the least score that an excerpt has. */
const MAX_EXCERPTS = 2;
const MIN_EXCERPT_SCORE = 0.2;

export interface StaanSettings {
  readonly apiKey: string;
  readonly url: string;
}

/** Staan's web search with excerpts for AI, which takes the key as a bearer token. */
export class Staan {
  readonly #apiKey: string;
  readonly #url: string;

  constructor(settings: StaanSettings) {
    this.#apiKey = settings.apiKey;
    this.#url = settings.url;
  }

  /**
   * The results of a search on the web in a market, the most relevant first, each with the excerpts
   * that Staan picks out of its page, or why there are none.
   */
  async fetchResults(
    query: string,
    market: Market,
    limits: CallLimits,
  ): Promise<Reading<readonly WebResult[]>> {
    const url = makeServiceUrl(this.#url, 'search/web');
    url.search = new URLSearchParams({
      q: query,
      market,
      extra_snippets: 'true',
      max_snippets: String(MAX_EXCERPTS),
      min_score: String(MIN_EXCERPT_SCORE),
    }).toString();
    const body = await fetchServiceJson(
      url,
      { method: 'GET', headers: { Authorization: `Bearer ${this.#apiKey}` } },
      'Staan',
      limits,
    );
    if (!body.ok) {
      return body;
    }
    const results = readResults(body.value);
    return results === null
      ? { ok: false, error: 'Staan gave no results to read.' }
      : { ok: true, value: results };
  }
}
