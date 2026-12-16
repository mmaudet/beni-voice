import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SOURCES } from '../conversation/sources.ts';
import {
  closeOwnSource,
  expectToHaveAnswered,
  fetchOwnSourceTurn,
  type OwnSourceSetup,
  type OwnSourceSkip,
  prepareOwnSource,
  requireOwnSource,
} from './own-source.ts';

// End-to-end tests of Beni with the weather, against the MCP server of beni-voice's own, which
// reads Open-Meteo's commercial API with the key in the Keychain, and the real language model's
// API. The questions go to the conversation as text, so that the tests check the model and the
// weather, not the transcription. They are the only tests that ask the real Open-Meteo, so the
// first run with the key is also what checks its hosts. Without the key they are skipped, and the
// notice that says so gives the command that adds it.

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
  });

  it("answers tomorrow's weather for another city, after saying that it checks the weather", async (context) => {
    const setup = requireOwnSource(prepared, context);
    const city = setup.config.place === 'Lyon' ? 'Marseille' : 'Lyon';

    const turn = await fetchOwnSourceTurn(setup, `Quel temps fera-t-il demain à ${city} ?`);

    expectToHaveAnswered(turn, WEATHER_PHRASE);
    expect(isNamed(turn.calls[0]?.place, city)).toBe(true);
    // The days count from today, so that tomorrow's weather takes two of them.
    const days = turn.calls[0]?.days;
    expect(typeof days === 'number' && days >= 2).toBe(true);
  });
});

/** Whether the model named the place, as a name that holds it, such as "Lyon, France". */
function isNamed(place: unknown, name: string): boolean {
  return typeof place === 'string' && place.toLowerCase().includes(name.toLowerCase());
}
