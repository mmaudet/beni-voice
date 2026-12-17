import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SOURCES } from '../conversation/sources.ts';
import { isRecord } from '../json.ts';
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

// End-to-end tests of Beni with the web, against the MCP server of beni-voice's own, which searches
// Staan's API with the key in the Keychain, and the real language model's API. The questions go to
// the conversation as text, so that the tests check the model and the web, not the transcription.
// They are the only tests that ask the real Staan, so the first run with the key is also what
// checks its API: its address, the parameters that the server sends, the shape of its answers, and
// that its excerpts, which may be longer, reach the model within the limit of 500 characters for
// each result. Without the key they are skipped, and the notice that says so gives the command that
// adds it.

let prepared: OwnSourceSetup | OwnSourceSkip = {
  ok: false,
  notice: 'the web tests did not start',
};

beforeAll(async () => {
  prepared = await prepareOwnSource(SOURCES.web);
});

afterAll(() => closeOwnSource(prepared));

describe('Beni with the web and the real language model', () => {
  it('answers a question about the news, after saying that it searches the web', async (context) => {
    const setup = requireOwnSource(prepared, context);

    const turn = await fetchOwnSourceTurn(setup, 'Quelle est l’actualité du jour en France ?');

    expectToHaveAnswered(turn, 'Je cherche sur le web.');
    expect(typeof turn.calls[0]?.query).toBe('string');
    expectToHaveFoundResults(turn);
  });
});

/**
 * Staan answered the first search with results to read, which is what the real API is checked by:
 * the model would answer from memory, or apologize, had the server told it of an error. The
 * session is in French, so the search was made in the French market. No result gives the model more
 * than 500 characters of excerpts.
 */
function expectToHaveFoundResults(turn: OwnSourceTurn): void {
  const [first] = turn.results;
  if (first?.ok !== true) {
    throw new Error('the model did not search the web, or the call failed');
  }
  expect(first.content.startsWith('Error: ') ? first.content : null).toBeNull();
  const report: unknown = JSON.parse(first.content);
  expect(isRecord(report) ? report.market : null).toBe('fr-fr');
  const results: readonly unknown[] =
    isRecord(report) && Array.isArray(report.results) ? report.results : [];
  expect(results).not.toEqual([]);
  const [best] = results;
  expect(isRecord(best) && typeof best.title === 'string' && Array.isArray(best.excerpts)).toBe(
    true,
  );
  expect(Math.max(...results.map(countExcerptCharacters))).toBeLessThanOrEqual(500);
}

/** How many characters of excerpts a result gives the model, counted as it does: in code points. */
function countExcerptCharacters(result: unknown): number {
  const excerpts: readonly unknown[] =
    isRecord(result) && Array.isArray(result.excerpts) ? result.excerpts : [];
  return excerpts.reduce<number>(
    (total, excerpt) => total + (typeof excerpt === 'string' ? Array.from(excerpt).length : 0),
    0,
  );
}
