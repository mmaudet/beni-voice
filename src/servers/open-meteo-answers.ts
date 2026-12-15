import { isRecord } from '../json.ts';

/** A place that Open-Meteo's geocoding found. */
export interface Place {
  readonly name: string;
  readonly country: string | null;
}

/** The first place that the geocoding found, or null when it found none. */
export function readPlace(body: unknown): Place | null {
  if (!isRecord(body) || !Array.isArray(body.results)) {
    return null;
  }
  const results: readonly unknown[] = body.results;
  const [first] = results;
  if (!isRecord(first) || typeof first.name !== 'string') {
    return null;
  }
  return { name: first.name, country: typeof first.country === 'string' ? first.country : null };
}
