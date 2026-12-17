import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SOURCES } from '../conversation/sources.ts';
import { isRecord } from '../json.ts';
import { parseCountryCode } from '../servers/country-code.ts';
import {
  closeOwnSource,
  expectToHaveAnswered,
  fetchOwnSourceTurn,
  type OwnSourceSetup,
  type OwnSourceSkip,
  type OwnSourceTurn,
  prepareOwnSource,
  requireOwnSource,
} from './own-source.ts';

// End-to-end tests of Beni with the weather, against the MCP server of beni-voice's own, which
// reads MET Norway's forecast, and the real language model's API. The questions go to the
// conversation as text, so that the tests check the model and the weather, not the transcription.
// They are the only tests that ask the real MET Norway, which needs no key: they run wherever the
// language model's key is in the Keychain. The server keeps each forecast on disk, in
// ~/.cache/beni-voice/met-norway, so that a second run within hours asks MET Norway for nothing.

const WEATHER_PHRASE = 'Je regarde la météo.';

let prepared: OwnSourceSetup | OwnSourceSkip = {
  ok: false,
  notice: 'the weather tests did not start',
};

beforeAll(async () => {
  prepared = await prepareOwnSource(SOURCES.weather);
});

afterAll(() => closeOwnSource(prepared));

describe('Beni with the weather and the real language model', () => {
  it("answers today's weather for the default city, after saying that it checks the weather", async (context) => {
    const setup = requireOwnSource(prepared, context);

    const turn = await fetchOwnSourceTurn(setup, 'Quel temps fait-il ?');

    expectToHaveAnswered(turn, WEATHER_PHRASE);
    expect(isNamed(turn.calls[0]?.place, setup.config.place)).toBe(true);
    expect(hasCountryCode(turn.calls[0]?.country)).toBe(true);
    expectToHaveFoundTheWeather(turn, 1);
  });

  it("answers tomorrow's weather for another city, after saying that it checks the weather", async (context) => {
    const setup = requireOwnSource(prepared, context);
    const city = setup.config.place === 'Lyon' ? 'Marseille' : 'Lyon';

    const turn = await fetchOwnSourceTurn(setup, `Quel temps fera-t-il demain à ${city} ?`);

    expectToHaveAnswered(turn, WEATHER_PHRASE);
    expect(isNamed(turn.calls[0]?.place, city)).toBe(true);
    expect(hasCountryCode(turn.calls[0]?.country)).toBe(true);
    // The days count from today, so that tomorrow's weather takes two of them.
    const days = turn.calls[0]?.days;
    expect(typeof days === 'number' && days >= 2).toBe(true);
    expectToHaveFoundTheWeather(turn, 2);
  });
});

/** Whether the model named the place, as a name that holds it, such as "Lyon, France". */
function isNamed(place: unknown, name: string): boolean {
  return typeof place === 'string' && place.toLowerCase().includes(name.toLowerCase());
}

/** Whether the model gave the country of the place, as the two-letter code that it is asked for. */
function hasCountryCode(country: unknown): boolean {
  return typeof country === 'string' && parseCountryCode(country) !== null;
}

/**
 * MET Norway answered the first call with the place that was found and at least the days that the
 * model asked for, which is what the real service is checked by: the model would answer from
 * memory, or apologize, had the server told it of an error.
 */
function expectToHaveFoundTheWeather(turn: OwnSourceTurn, days: number): void {
  const [first] = turn.results;
  if (first?.ok !== true) {
    throw new Error('the model did not ask for the weather, or the call failed');
  }
  expect(first.content.startsWith('Error: ') ? first.content : null).toBeNull();
  const report: unknown = JSON.parse(first.content);
  if (!isRecord(report)) {
    throw new Error(`the weather is not an object: ${first.content}`);
  }
  const { place, current } = report;
  expect(
    isRecord(place) && typeof place.name === 'string' && typeof place.country === 'string',
  ).toBe(true);
  expect(isRecord(current) && typeof current.temperature === 'number').toBe(true);
  expect(isRecord(current) && typeof current.sky === 'string').toBe(true);
  const forecast: readonly unknown[] = Array.isArray(report.days) ? report.days : [];
  expect(forecast.length).toBeGreaterThanOrEqual(days);
  for (const day of forecast) {
    expect(isRecord(day) && typeof day.date === 'string' && typeof day.sky === 'string').toBe(true);
    expect(
      isRecord(day) &&
        typeof day.temperature_min === 'number' &&
        typeof day.temperature_max === 'number',
    ).toBe(true);
  }
}
