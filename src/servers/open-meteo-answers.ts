import { isRecord } from '../json.ts';

/** What the model reads of the current conditions: Open-Meteo's own names for them. */
export const CURRENT_VARIABLES = ['temperature_2m', 'weather_code'] as const;

/** What the model reads of each day. */
export const DAILY_VARIABLES = [
  'weather_code',
  'temperature_2m_max',
  'temperature_2m_min',
  'precipitation_probability_max',
  'precipitation_sum',
] as const;

/** A place that Open-Meteo's geocoding found. */
export interface Place {
  readonly name: string;
  readonly country: string | null;
  readonly latitude: number;
  readonly longitude: number;
}

/** The current conditions of a place, and the days of its forecast from today. */
export interface Forecast {
  readonly current: Readonly<Record<string, unknown>>;
  readonly days: readonly Readonly<Record<string, unknown>>[];
}

/** The first place that the geocoding found, or null when it found none. */
export function readPlace(body: unknown): Place | null {
  if (!isRecord(body) || !Array.isArray(body.results)) {
    return null;
  }
  const results: readonly unknown[] = body.results;
  const [first] = results;
  if (
    !isRecord(first) ||
    typeof first.name !== 'string' ||
    typeof first.latitude !== 'number' ||
    typeof first.longitude !== 'number'
  ) {
    return null;
  }
  return {
    name: first.name,
    country: typeof first.country === 'string' ? first.country : null,
    latitude: first.latitude,
    longitude: first.longitude,
  };
}

/**
 * The current conditions and the days of a forecast, where Open-Meteo gives each variable of the
 * days as a column of values: each day gets its own row, with the date. A value that Open-Meteo
 * does not give is null.
 */
export function readForecast(body: unknown): Forecast | null {
  if (!isRecord(body) || !isRecord(body.current) || !isRecord(body.daily)) {
    return null;
  }
  const { current, daily } = body;
  if (!Array.isArray(daily.time)) {
    return null;
  }
  const dates: readonly unknown[] = daily.time;
  return {
    current: Object.fromEntries(CURRENT_VARIABLES.map((name) => [name, current[name] ?? null])),
    days: dates.map((date, index) => ({
      date,
      ...Object.fromEntries(DAILY_VARIABLES.map((name) => [name, readValueAt(daily[name], index)])),
    })),
  };
}

/** The value at an index of a column of values, or null when the column has none there. */
function readValueAt(column: unknown, index: number): unknown {
  if (!Array.isArray(column)) {
    return null;
  }
  const values: readonly unknown[] = column;
  return values[index] ?? null;
}
