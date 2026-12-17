import { HOUR_MS } from './met-norway-answers.ts';

/** One step of a fake forecast from MET Norway, in the words of a test. */
export interface FakeStep {
  /** The time of the step, as an ISO time in UTC: 2026-12-17T04:00:00Z. */
  readonly time: string;
  /** The air temperature, in degrees Celsius. */
  readonly temperature?: number;
  /** The next hour: its symbol, as MET Norway writes it, and its rain in millimetres. */
  readonly hour?: { readonly symbol: string; readonly rain?: number };
  /** The next six hours: its symbol, its lowest and highest temperatures and its rain. */
  readonly six?: {
    readonly symbol: string;
    readonly min?: number;
    readonly max?: number;
    readonly rain?: number;
  };
  /** The symbol of the next twelve hours. */
  readonly twelve?: string;
}

/** The answer of MET Norway's Locationforecast 2.0 with these steps, in the shape it has. */
export function makeForecastBody(steps: readonly FakeStep[]): unknown {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [4.848, 45.749, 173] },
    properties: {
      meta: {
        updated_at: '2026-12-17T01:19:07Z',
        units: { air_temperature: 'celsius', precipitation_amount: 'mm' },
      },
      timeseries: steps.map(makeTimeseriesEntry),
    },
  };
}

function makeTimeseriesEntry(step: FakeStep): unknown {
  return {
    time: step.time,
    data: {
      instant: {
        details: {
          ...(step.temperature === undefined ? {} : { air_temperature: step.temperature }),
          wind_speed: 3.2,
          relative_humidity: 80,
        },
      },
      ...(step.twelve === undefined
        ? {}
        : { next_12_hours: { summary: { symbol_code: step.twelve }, details: {} } }),
      ...(step.hour === undefined
        ? {}
        : {
            next_1_hours: {
              summary: { symbol_code: step.hour.symbol },
              details: step.hour.rain === undefined ? {} : { precipitation_amount: step.hour.rain },
            },
          }),
      ...(step.six === undefined
        ? {}
        : {
            next_6_hours: {
              summary: { symbol_code: step.six.symbol },
              details: {
                ...(step.six.max === undefined ? {} : { air_temperature_max: step.six.max }),
                ...(step.six.min === undefined ? {} : { air_temperature_min: step.six.min }),
                ...(step.six.rain === undefined ? {} : { precipitation_amount: step.six.rain }),
              },
            },
          }),
    },
  };
}

/**
 * Steps an hour apart from a time, as many as asked, which a test shapes from the index of each:
 * cloudy and dry at 10 degrees, unless it says otherwise.
 */
export function makeHourlySteps(
  from: string,
  count: number,
  shape: (index: number) => Partial<FakeStep> = () => ({}),
): FakeStep[] {
  return makeSteps(from, count, HOUR_MS, (index) => ({
    temperature: 10,
    hour: { symbol: 'cloudy_day', rain: 0 },
    twelve: 'cloudy',
    ...shape(index),
  }));
}

/** Steps six hours apart from a time, which hold the six hours that follow as well. */
export function makeSixHourlySteps(
  from: string,
  count: number,
  shape: (index: number) => Partial<FakeStep> = () => ({}),
): FakeStep[] {
  return makeSteps(from, count, 6 * HOUR_MS, (index) => ({
    temperature: 10,
    six: { symbol: 'cloudy', min: 9, max: 11, rain: 0 },
    twelve: 'cloudy',
    ...shape(index),
  }));
}

function makeSteps(
  from: string,
  count: number,
  spacingMs: number,
  shape: (index: number) => Partial<FakeStep>,
): FakeStep[] {
  const start = Date.parse(from);
  return Array.from({ length: count }, (_, index) => ({
    ...shape(index),
    time: new Date(start + index * spacingMs).toISOString().replace('.000Z', 'Z'),
  }));
}
