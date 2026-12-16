/**
 * The base URL of Staan's API, as its documentation gives it at https://docs.staan.ai/introduction.
 */
export const STAAN_URL = 'https://api.staan.ai/v2';

/** The markets of Staan that Beni searches in, one for each language of its sessions. */
export type Market = 'fr-fr' | 'en-us';

export interface StaanSettings {
  readonly apiKey: string;
  readonly url: string;
}
