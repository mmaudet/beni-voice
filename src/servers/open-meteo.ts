/**
 * The host of Open-Meteo's commercial geocoding, by the rule that its URL takes the prefix
 * customer-. The free API is for non-commercial use only.
 */
export const COMMERCIAL_GEOCODING_URL = 'https://customer-geocoding-api.open-meteo.com';

/** What reading from Open-Meteo gave: a value, or why there is none, for the model to read. */
export type Reading<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

export interface OpenMeteoSettings {
  readonly apiKey: string;
  readonly geocodingUrl: string;
}
