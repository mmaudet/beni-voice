import { describe, expect, it } from 'vitest';

import { type ForecastStep, readSteps, summarizeForecast } from './met-norway-answers.ts';
import {
  type FakeStep,
  makeForecastBody,
  makeHourlySteps,
  makeSixHourlySteps,
} from './test-forecasts.ts';

/** The steps that the server reads from a forecast made of these steps. */
function read(fakeSteps: readonly FakeStep[]): readonly ForecastStep[] {
  const steps = readSteps(makeForecastBody(fakeSteps));
  if (steps === null) {
    throw new Error('the fake forecast holds no step');
  }
  return steps;
}

/** A time given as an ISO time, in milliseconds since the epoch. */
function at(time: string): number {
  return Date.parse(time);
}

describe('the steps of a forecast', () => {
  it('hold the temperature of each, and the sky and the rain that follow it', () => {
    const steps = read([
      {
        time: '2026-12-17T04:00:00Z',
        temperature: 9,
        hour: { symbol: 'cloudy', rain: 0.2 },
        six: { symbol: 'rain', min: 9.2, max: 11.1, rain: 1.4 },
        twelve: 'partlycloudy_day',
      },
    ]);

    expect(steps).toEqual([
      {
        time: at('2026-12-17T04:00:00Z'),
        temperature: 9,
        hour: { sky: 'cloudy', rain: 0.2 },
        sixHours: { sky: 'rain', rain: 1.4, min: 9.2, max: 11.1 },
        twelveHoursSky: 'partlycloudy',
      },
    ]);
  });

  it('come in time order, whatever the order that MET Norway gave them in', () => {
    const steps = read([
      { time: '2026-12-17T06:00:00Z', temperature: 3 },
      { time: '2026-12-17T04:00:00Z', temperature: 1 },
      { time: '2026-12-17T05:00:00Z', temperature: 2 },
    ]);

    expect(steps.map((step) => step.temperature)).toEqual([1, 2, 3]);
  });

  it.each([
    ['clearsky_night', 'clearsky'],
    ['partlycloudy_day', 'partlycloudy'],
    ['lightrainshowers_polartwilight', 'lightrainshowers'],
    ['heavyrainandthunder', 'heavyrainandthunder'],
    ['rain', 'rain'],
  ])('give the sky as %s without its day or night, %s', (symbol, sky) => {
    const [step] = read([{ time: '2026-12-17T04:00:00Z', hour: { symbol } }]);

    expect(step?.hour?.sky).toBe(sky);
  });

  it('hold null for what MET Norway does not give', () => {
    const steps = read([{ time: '2026-12-17T04:00:00Z' }]);

    expect(steps).toEqual([
      {
        time: at('2026-12-17T04:00:00Z'),
        temperature: null,
        hour: null,
        sixHours: null,
        twelveHoursSky: null,
      },
    ]);
  });

  it('hold null for the rain and the extremes that a period does not give', () => {
    const [step] = read([
      {
        time: '2026-12-17T04:00:00Z',
        hour: { symbol: 'cloudy' },
        six: { symbol: 'cloudy' },
      },
    ]);

    expect(step?.hour).toEqual({ sky: 'cloudy', rain: null });
    expect(step?.sixHours).toEqual({ sky: 'cloudy', rain: null, min: null, max: null });
  });

  it('leave out a step that is not in the shape of a step', () => {
    const body = {
      properties: {
        timeseries: [
          null,
          'soon',
          { time: 'soon', data: {} },
          { time: '2026-12-17T04:00:00Z' },
          { time: 5, data: {} },
          { time: '2026-12-17T05:00:00Z', data: { instant: { details: { air_temperature: 4 } } } },
        ],
      },
    };

    expect(readSteps(body)?.map((step) => step.temperature)).toEqual([4]);
  });

  it.each([
    ['null', null],
    ['a string', 'forecast'],
    ['an object with no properties', {}],
    ['properties with no timeseries', { properties: {} }],
    ['an empty timeseries', { properties: { timeseries: [] } }],
    ['a timeseries of steps with no time', { properties: { timeseries: [{ data: {} }] } }],
  ])('are none when MET Norway answers with %s', (_, body) => {
    expect(readSteps(body)).toBeNull();
  });
});

describe('the forecast as the model reads it', () => {
  it('gives the current conditions of the step that now falls in, not those of the first one', () => {
    const steps = read(
      makeHourlySteps('2026-12-17T04:00:00Z', 5, (index) => ({
        temperature: index,
        hour: { symbol: index === 2 ? 'rain_day' : 'cloudy_day' },
      })),
    );

    const summary = summarizeForecast(steps, {
      now: at('2026-12-17T06:41:00Z'),
      timeZone: 'UTC',
      days: 1,
    });

    expect(summary.current).toEqual({ temperature: 2, sky: 'rain' });
  });

  it('gives the current conditions of the first step when now is before it, of the last when after', () => {
    const steps = read(
      makeHourlySteps('2026-12-17T04:00:00Z', 3, (index) => ({ temperature: index })),
    );
    const options = { timeZone: 'UTC', days: 1 };

    expect(
      summarizeForecast(steps, { ...options, now: at('2026-12-17T01:00:00Z') }).current.temperature,
    ).toBe(0);
    expect(
      summarizeForecast(steps, { ...options, now: at('2026-12-19T01:00:00Z') }).current.temperature,
    ).toBe(2);
  });

  it('gives the sky of the next six hours, or of the next twelve, when the step has no hour', () => {
    const sixHours = read([{ time: '2026-12-17T00:00:00Z', six: { symbol: 'fog_night' } }]);
    const twelveHours = read([{ time: '2026-12-17T00:00:00Z', twelve: 'snow' }]);
    const options = { now: at('2026-12-17T00:00:00Z'), timeZone: 'UTC', days: 1 };

    expect(summarizeForecast(sixHours, options).current.sky).toBe('fog');
    expect(summarizeForecast(twelveHours, options).current.sky).toBe('snow');
  });

  it('starts with the day of the current step, which holds the hours from now on, not those over', () => {
    const steps = read(
      makeHourlySteps('2026-12-17T00:00:00Z', 30, (index) => ({
        temperature: index,
        hour: { symbol: 'cloudy', rain: 1 },
      })),
    );

    const { days } = summarizeForecast(steps, {
      now: at('2026-12-17T12:20:00Z'),
      timeZone: 'UTC',
      days: 2,
    });

    expect(days).toMatchObject([
      { date: '2026-12-17', temperature_min: 12, temperature_max: 23, rain_mm: 12 },
      { date: '2026-12-18', temperature_min: 24, temperature_max: 29, rain_mm: 6 },
    ]);
  });

  it("cuts the days where the place's days are, and not at midnight UTC", () => {
    const steps = read(
      makeHourlySteps('2026-12-17T12:00:00Z', 33, (index) => ({
        temperature: index,
        hour: { symbol: 'cloudy_day', rain: 0.1 },
      })),
    );

    const { days } = summarizeForecast(steps, {
      now: at('2026-12-17T12:30:00Z'),
      timeZone: 'Asia/Tokyo',
      days: 3,
    });

    expect(
      days.map(({ date, temperature_min, temperature_max, rain_mm }) => [
        date,
        temperature_min,
        temperature_max,
        rain_mm,
      ]),
    ).toEqual([
      ['2026-12-17', 0, 2, 0.3],
      ['2026-12-18', 3, 26, 2.4],
      ['2026-12-19', 27, 32, 0.6],
    ]);
  });

  it('gives the day before, west of UTC, to the hours that are still of it there', () => {
    const steps = read(makeHourlySteps('2026-12-17T03:00:00Z', 30));

    const { days } = summarizeForecast(steps, {
      now: at('2026-12-17T03:10:00Z'),
      timeZone: 'America/New_York',
      days: 7,
    });

    expect(days.map((day) => day.date)).toEqual(['2026-12-16', '2026-12-17', '2026-12-18']);
  });

  it('cuts the days at the local midnight of a place whose time zone is not a whole number of hours', () => {
    const steps = read(
      makeHourlySteps('2026-12-17T17:00:00Z', 3, (index) => ({ temperature: index })),
    );

    const { days } = summarizeForecast(steps, {
      now: at('2026-12-17T17:00:00Z'),
      timeZone: 'Asia/Kolkata',
      days: 7,
    });

    expect(
      days.map(({ date, temperature_min, temperature_max }) => [
        date,
        temperature_min,
        temperature_max,
      ]),
    ).toEqual([
      ['2026-12-17', 0, 1],
      ['2026-12-18', 2, 2],
    ]);
  });

  it('adds up the rain of the hours, and rounds it to a tenth of a millimetre', () => {
    const steps = read(
      makeHourlySteps('2026-12-17T00:00:00Z', 3, () => ({ hour: { symbol: 'rain', rain: 0.1 } })),
    );

    const { days } = summarizeForecast(steps, {
      now: at('2026-12-17T00:00:00Z'),
      timeZone: 'UTC',
      days: 1,
    });

    expect(days[0]?.rain_mm).toBe(0.3);
  });

  it('gives no rain, rather than none that fell, when the forecast does not say', () => {
    const steps = read(
      makeHourlySteps('2026-12-17T00:00:00Z', 3, () => ({ hour: { symbol: 'rain' } })),
    );

    const { days } = summarizeForecast(steps, {
      now: at('2026-12-17T00:00:00Z'),
      timeZone: 'UTC',
      days: 1,
    });

    expect(days[0]?.rain_mm).toBeNull();
  });

  it('takes the lowest and the highest temperatures of the six hours past the hours, and their rain by their middle', () => {
    const steps = read([
      ...makeSixHourlySteps('2026-12-20T00:00:00Z', 4, (index) => ({
        temperature: 10,
        six: {
          symbol: 'rain',
          min: [3, 5, 8, 6][index] ?? 0,
          max: [6, 12, 15, 9][index] ?? 0,
          rain: [1.1, 0.4, 0, 2.5][index] ?? 0,
        },
      })),
      { time: '2026-12-21T00:00:00Z', temperature: 7 },
    ]);

    const { days } = summarizeForecast(steps, {
      now: at('2026-12-20T00:00:00Z'),
      timeZone: 'Europe/Paris',
      days: 7,
    });

    expect(days).toMatchObject([
      { date: '2026-12-20', temperature_min: 3, temperature_max: 15, rain_mm: 4 },
      { date: '2026-12-21', temperature_min: 7, temperature_max: 7, rain_mm: null },
    ]);
  });

  it('gives the rain of a six-hour period to the day that its middle falls in', () => {
    const steps = read([
      { time: '2026-12-17T18:00:00Z', temperature: 5, six: { symbol: 'rain', rain: 2 } },
      { time: '2026-12-18T00:00:00Z', temperature: 5 },
    ]);

    // The period runs from 23:30 on the 17th to 05:30 on the 18th in India: mostly of the 18th.
    const { days } = summarizeForecast(steps, {
      now: at('2026-12-17T18:00:00Z'),
      timeZone: 'Asia/Kolkata',
      days: 7,
    });

    expect(days.map(({ date, rain_mm }) => [date, rain_mm])).toEqual([
      ['2026-12-17', null],
      ['2026-12-18', 2],
    ]);
  });

  it('leaves out the six hours of a step when the next step comes before they end', () => {
    const steps = read([
      { time: '2026-12-17T10:00:00Z', hour: { symbol: 'rain', rain: 1 } },
      { time: '2026-12-17T11:00:00Z', six: { symbol: 'rain', min: -9, max: 40, rain: 99 } },
      { time: '2026-12-17T12:00:00Z', temperature: 10, hour: { symbol: 'rain', rain: 1 } },
    ]);

    const { days } = summarizeForecast(steps, {
      now: at('2026-12-17T10:00:00Z'),
      timeZone: 'UTC',
      days: 1,
    });

    expect(days[0]).toMatchObject({ temperature_min: 10, temperature_max: 10, rain_mm: 2 });
  });

  it('counts the rain of each hour and of each period once, where the hours give way to the periods', () => {
    const steps = read([
      ...makeHourlySteps('2026-12-19T10:00:00Z', 8, (index) => ({
        hour: { symbol: 'rain', rain: 1 },
        // A period that the hours already cover, and that must not be added to them.
        ...(index < 2 ? { six: { symbol: 'rain', min: 5, max: 6, rain: 99 } } : {}),
      })),
      {
        time: '2026-12-19T18:00:00Z',
        temperature: 8,
        six: { symbol: 'rain', min: 6, max: 9, rain: 4.5 },
        twelve: 'rain',
      },
      {
        time: '2026-12-20T00:00:00Z',
        temperature: 7,
        six: { symbol: 'rain', min: 5.8, max: 7, rain: 1.1 },
        twelve: 'rain',
      },
      { time: '2026-12-20T06:00:00Z', temperature: 7 },
    ]);

    const { days } = summarizeForecast(steps, {
      now: at('2026-12-19T10:00:00Z'),
      timeZone: 'UTC',
      days: 7,
    });

    expect(days).toMatchObject([
      { date: '2026-12-19', temperature_min: 6, temperature_max: 10, rain_mm: 12.5 },
      { date: '2026-12-20', temperature_min: 5.8, temperature_max: 7, rain_mm: 1.1 },
    ]);
  });

  it('gives the sky that MET Norway gives for the twelve hours after the step nearest to six in the morning', () => {
    const steps = read(
      makeHourlySteps('2026-12-17T00:00:00Z', 24, (index) => ({
        twelve: index === 6 ? 'rain_day' : index === 5 ? 'fog' : 'cloudy',
      })),
    );

    const { days } = summarizeForecast(steps, {
      now: at('2026-12-17T00:00:00Z'),
      timeZone: 'UTC',
      days: 1,
    });

    expect(days[0]?.sky).toBe('rain');
  });

  it('takes the sky of the step nearest to six in the morning where the place is, and the later one when two are as near', () => {
    const steps = read([
      { time: '2026-12-17T00:00:00Z', twelve: 'clearsky_night' },
      { time: '2026-12-17T06:00:00Z', twelve: 'fog' },
      { time: '2026-12-17T12:00:00Z', twelve: 'rain' },
      { time: '2026-12-17T18:00:00Z', twelve: 'snow' },
    ]);

    // At 03:00 and 09:00 in Moscow, three hours from six either way.
    const { days } = summarizeForecast(steps, {
      now: at('2026-12-17T00:00:00Z'),
      timeZone: 'Europe/Moscow',
      days: 1,
    });

    expect(days[0]?.sky).toBe('fog');
  });

  it('takes the sky of the six hours nearest to noon when no step gives twelve hours', () => {
    const steps = read([
      { time: '2026-12-17T00:00:00Z', six: { symbol: 'snow' } },
      { time: '2026-12-17T06:00:00Z', six: { symbol: 'rain_day' } },
      { time: '2026-12-17T12:00:00Z', six: { symbol: 'fair_day' } },
      { time: '2026-12-17T18:00:00Z', six: { symbol: 'clearsky_night' } },
    ]);

    const { days } = summarizeForecast(steps, {
      now: at('2026-12-17T00:00:00Z'),
      timeZone: 'UTC',
      days: 1,
    });

    expect(days[0]?.sky).toBe('fair');
  });

  it('gives null for what the steps of a day do not say', () => {
    const steps = read([{ time: '2026-12-17T00:00:00Z' }]);

    const summary = summarizeForecast(steps, {
      now: at('2026-12-17T00:00:00Z'),
      timeZone: 'UTC',
      days: 1,
    });

    expect(summary).toEqual({
      current: { temperature: null, sky: null },
      days: [
        {
          date: '2026-12-17',
          sky: null,
          temperature_min: null,
          temperature_max: null,
          rain_mm: null,
        },
      ],
    });
  });

  it('gives no more days than were asked for, and no more than the forecast holds', () => {
    const steps = read(makeHourlySteps('2026-12-17T00:00:00Z', 72));
    const options = { now: at('2026-12-17T00:00:00Z'), timeZone: 'UTC' };

    expect(summarizeForecast(steps, { ...options, days: 2 }).days).toHaveLength(2);
    expect(summarizeForecast(steps, { ...options, days: 7 }).days).toHaveLength(3);
  });

  it('gives nothing for a forecast with no steps', () => {
    expect(summarizeForecast([], { now: 0, timeZone: 'UTC', days: 1 })).toEqual({
      current: { temperature: null, sky: null },
      days: [],
    });
  });
});
