import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  closeFakeHttpServers,
  type FakeHttpServer,
  startFakeHttpServer,
} from '../adapters/fake-http-server.ts';
import type { RunningToolServer, ToolServerStart } from '../adapters/mcp-tool-server.ts';
import {
  closeToolServers,
  startToolServer,
  tryToStartToolServer,
} from '../adapters/test-tool-servers.ts';
import { API_KEY_ENV, LANGUAGE_ENV, TOOL_TIMEOUT_ENV } from '../server-env.ts';
import { callToolAndHearAll, makeSlowAnswer, readReport, readRequest } from './test-tool-calls.ts';
import { STAAN_URL_ENV } from './web-settings.ts';

const WEB_SERVER = fileURLToPath(new URL('web-server.ts', import.meta.url));

const KEY = 'fake-staan-key';

/** A sentence of 50 characters, with which the tests make excerpts of a length that they know. */
const SENTENCE = 'Le second tour a lieu dimanche, dans chaque ville.';

/** An excerpt of this many sentences, set apart by spaces: 51 characters each, less the last. */
function makeExcerpt(sentences: number): string {
  return Array.from({ length: sentences }, () => SENTENCE).join(' ');
}

/** What Staan answers for a search with excerpts, as its documentation shows it. */
const ANSWER_FOR_AN_ELECTION = {
  search_id: 'search-1',
  query: { q: 'résultats élections', market: 'fr-fr', count: 10, offset: 0 },
  web: {
    results: [
      {
        title: 'Élections : les résultats du second tour',
        url: 'https://www.exemple-journal.fr/politique/resultats-second-tour',
        snippet: 'Les résultats du second tour, ville par ville.',
        display_url: 'www.exemple-journal.fr > politique > resultats-second-tour',
        hostname: 'www.exemple-journal.fr',
        published_date: '2026-12-14T21:30:00.000Z',
        extra_snippets: [
          { chunk: 'La liste de la maire sortante l’emporte avec 54 % des voix.', score: 0.83 },
          { chunk: 'La participation s’établit à 61 %, en hausse de trois points.', score: 0.42 },
        ],
      },
      {
        title: 'Second tour : la soirée en direct',
        url: 'https://www.radio-exemple.fr/direct/second-tour',
        snippet: 'Suivez la soirée électorale.',
        display_url: 'www.radio-exemple.fr > direct > second-tour',
        hostname: 'www.radio-exemple.fr',
        extra_snippets: [
          { chunk: 'La maire sortante est réélue dès le premier décompte.', score: 0.7 },
        ],
      },
    ],
  },
};

afterEach(async () => {
  await closeToolServers();
  await closeFakeHttpServers();
});

const WEB_COMMAND = { name: 'staan', command: process.execPath, args: [WEB_SERVER] };

/** Tries to start the web server with this environment. */
function tryToStartTheServer(env: Readonly<Record<string, string>>): Promise<ToolServerStart> {
  return tryToStartToolServer({ ...WEB_COMMAND, env });
}

interface WebServer {
  readonly server: RunningToolServer;
  readonly staan: FakeHttpServer;
}

/**
 * Starts the web server for a session in French against a fake server, in place of Staan's API at
 * its base URL, with more of the environment if the test needs it.
 */
async function startTheServer(extraEnv: Readonly<Record<string, string>> = {}): Promise<WebServer> {
  const staan = await startFakeHttpServer({ status: 200, body: ANSWER_FOR_AN_ELECTION });
  const server = await startToolServer({
    ...WEB_COMMAND,
    env: {
      [API_KEY_ENV]: KEY,
      [LANGUAGE_ENV]: 'fr',
      [STAAN_URL_ENV]: `${staan.url}/v2`,
      ...extraEnv,
    },
  });
  return { server, staan };
}

/**
 * Starts the web server for a session in French against this host in place of Staan's API,
 * searches the web, and returns all that it said.
 */
function callAndHearAll(host: FakeHttpServer): Promise<string> {
  return callToolAndHearAll({
    script: WEB_SERVER,
    env: { [API_KEY_ENV]: KEY, [LANGUAGE_ENV]: 'fr', [STAAN_URL_ENV]: `${host.url}/v2` },
    tool: 'search_web',
    args: { query: 'résultats élections' },
  });
}

describe('the web server', () => {
  it('lists search_web, declared read-only, that takes a query and nothing else', async () => {
    const { server } = await startTheServer();

    expect(server.tools).toHaveLength(1);
    expect(server.tools[0]).toMatchObject({ name: 'search_web', readOnly: true });
    expect(server.tools[0]?.inputSchema).toMatchObject({
      type: 'object',
      properties: { query: {} },
      required: ['query'],
    });
    expect(Object.keys(server.tools[0]?.inputSchema.properties ?? {})).toEqual(['query']);
  });

  it('tells the model in its description how many characters of excerpts a result gives', async () => {
    const { server } = await startTheServer();

    expect(server.tools[0]?.description).toContain('500 characters of excerpts');
  });

  it('does not start without its key, and says where it looks for it', async () => {
    const start = await tryToStartTheServer({ [LANGUAGE_ENV]: 'fr' });

    expect(start.ok).toBe(false);
    expect(!start.ok && start.error).toContain(API_KEY_ENV);
  });

  it('does not start without the language of the session, and says where it looks for it', async () => {
    const start = await tryToStartTheServer({ [API_KEY_ENV]: KEY });

    expect(start.ok).toBe(false);
    expect(!start.ok && start.error).toContain(LANGUAGE_ENV);
  });

  it('returns for each result its title, its site, its date and its excerpts, the most relevant first', async () => {
    const { server } = await startTheServer();

    const result = await server.callTool('search_web', { query: 'résultats élections' });

    expect(readReport(result)).toEqual({
      market: 'fr-fr',
      results: [
        {
          title: 'Élections : les résultats du second tour',
          site: 'www.exemple-journal.fr',
          published_date: '2026-12-14T21:30:00.000Z',
          excerpts: [
            'La liste de la maire sortante l’emporte avec 54 % des voix.',
            'La participation s’établit à 61 %, en hausse de trois points.',
          ],
        },
        {
          title: 'Second tour : la soirée en direct',
          site: 'www.radio-exemple.fr',
          published_date: null,
          excerpts: ['La maire sortante est réélue dès le premier décompte.'],
        },
      ],
    });
  });

  it("asks Staan's web search of its API, with the query", async () => {
    const { server, staan } = await startTheServer();

    await server.callTool('search_web', { query: 'résultats élections second tour' });

    const { path, query } = readRequest(staan);
    expect(path).toBe('/v2/search/web');
    expect(query).toMatchObject({ q: 'résultats élections second tour' });
  });

  it('asks for the excerpts of the pages, and not only for the results of the search', async () => {
    const { server, staan } = await startTheServer();

    await server.callTool('search_web', { query: 'résultats élections' });

    expect(readRequest(staan).query).toMatchObject({
      extra_snippets: 'true',
      max_snippets: '2',
      min_score: '0.2',
    });
  });

  it.each([
    ['fr', 'fr-fr'],
    ['en', 'en-us'],
  ])('searches the market of a session in %s: %s', async (language, market) => {
    const { server, staan } = await startTheServer({ [LANGUAGE_ENV]: language });

    const result = await server.callTool('search_web', { query: 'election results' });

    expect(readRequest(staan).query).toMatchObject({ market });
    expect(readReport(result)).toMatchObject({ market });
  });

  it.each(['en', 'de', null])(
    'searches the market of the session, whatever language the model says it speaks: %s',
    async (language) => {
      const { server, staan } = await startTheServer();

      await server.callTool('search_web', { query: 'résultats élections', language });

      expect(readRequest(staan).query).toMatchObject({ market: 'fr-fr' });
    },
  );

  it('sends its key as a bearer token, and never in the address or in what it returns', async () => {
    const { server, staan } = await startTheServer();

    const result = await server.callTool('search_web', { query: 'résultats élections' });

    expect(staan.headers.map((headers) => headers.authorization)).toEqual([`Bearer ${KEY}`]);
    expect(staan.requests.map(({ route }) => route).join('\n')).not.toContain(KEY);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('gives the preview of the search for a page that Staan picked no excerpt of', async () => {
    const { server, staan } = await startTheServer();
    staan.changeAnswer({
      status: 200,
      body: {
        web: {
          results: [
            {
              title: 'Un blog',
              snippet: 'Un billet sur le second tour.',
              hostname: 'blog.exemple.fr',
              extra_snippets: [],
            },
            { title: 'Un forum', snippet: 'Un fil de discussion.', hostname: 'forum.exemple.fr' },
            {
              title: 'Un site fermé',
              snippet: '',
              hostname: 'ferme.exemple.fr',
              extra_snippets: [],
            },
          ],
        },
      },
    });

    const report = readReport(await server.callTool('search_web', { query: 'second tour' }));

    expect(report).toMatchObject({
      results: [
        { title: 'Un blog', excerpts: ['Un billet sur le second tour.'] },
        { title: 'Un forum', excerpts: ['Un fil de discussion.'] },
        { title: 'Un site fermé', excerpts: [] },
      ],
    });
  });

  it('reads the first five results of the ten that Staan gives, as Beni says little', async () => {
    const { server, staan } = await startTheServer();
    const ten = Array.from({ length: 10 }, (_, index) => ({
      title: `Résultat ${String(index + 1)}`,
      hostname: `site-${String(index + 1)}.exemple.fr`,
      extra_snippets: [{ chunk: `Extrait ${String(index + 1)}`, score: 0.5 }],
    }));
    staan.changeAnswer({ status: 200, body: { web: { results: ten } } });

    const report = readReport(await server.callTool('search_web', { query: 'résultat' }));

    expect(report).toMatchObject({
      results: [
        { title: 'Résultat 1' },
        { title: 'Résultat 2' },
        { title: 'Résultat 3' },
        { title: 'Résultat 4' },
        { title: 'Résultat 5' },
      ],
    });
  });

  it('gives at most 500 characters of excerpts for each result, cut at the end of a sentence', async () => {
    const { server, staan } = await startTheServer();
    staan.changeAnswer({
      status: 200,
      body: {
        web: {
          results: [
            {
              title: 'Un long article',
              hostname: 'long.exemple.fr',
              extra_snippets: [
                { chunk: makeExcerpt(2), score: 0.9 },
                { chunk: makeExcerpt(20), score: 0.8 },
                { chunk: 'Un extrait qui arrive trop tard.', score: 0.7 },
              ],
            },
            {
              title: 'Un autre article',
              hostname: 'autre.exemple.fr',
              extra_snippets: [{ chunk: makeExcerpt(20), score: 0.6 }],
            },
          ],
        },
      },
    });

    const report = readReport(await server.callTool('search_web', { query: 'second tour' }));

    // The first excerpt has 101 characters, so the second has room for 399, its space and ellipsis
    // included: its seven first sentences, of 356 characters, and the 2 of the ellipsis. The third
    // comes after the cut one, so it is left out.
    expect(report).toMatchObject({
      results: [
        { title: 'Un long article', excerpts: [makeExcerpt(2), `${makeExcerpt(7)} …`] },
        { title: 'Un autre article', excerpts: [`${makeExcerpt(9)} …`] },
      ],
    });
  });

  it('gives at most 500 characters of the preview of a page that Staan picked no excerpt of', async () => {
    const { server, staan } = await startTheServer();
    staan.changeAnswer({
      status: 200,
      body: {
        web: {
          results: [
            {
              title: 'Un blog',
              snippet: makeExcerpt(20),
              hostname: 'blog.exemple.fr',
              extra_snippets: [],
            },
          ],
        },
      },
    });

    const report = readReport(await server.callTool('search_web', { query: 'second tour' }));

    expect(report).toMatchObject({ results: [{ excerpts: [`${makeExcerpt(9)} …`] }] });
  });

  it('gives a null for the site and the date that Staan does not give, and leaves out a result with no title', async () => {
    const { server, staan } = await startTheServer();
    staan.changeAnswer({
      status: 200,
      body: {
        web: {
          results: [
            { title: 'Sans site', extra_snippets: [{ chunk: 'Un extrait', score: 0.4 }] },
            {
              title: 'Sans date',
              hostname: 'sans-date.exemple.fr',
              published_date: '',
              extra_snippets: [{ chunk: 'Un autre', score: 0.4 }],
            },
            {
              title: 'Une date qui n’en est pas une',
              hostname: 'date-fausse.exemple.fr',
              published_date: 1_765_747_800,
              extra_snippets: [{ chunk: 'Encore un', score: 0.4 }],
            },
            { hostname: 'sans-titre.exemple.fr', extra_snippets: [{ chunk: 'Autre', score: 0.4 }] },
            'not a result',
          ],
        },
      },
    });

    const report = readReport(await server.callTool('search_web', { query: 'sans' }));

    expect(report).toEqual({
      market: 'fr-fr',
      results: [
        { title: 'Sans site', site: null, published_date: null, excerpts: ['Un extrait'] },
        {
          title: 'Sans date',
          site: 'sans-date.exemple.fr',
          published_date: null,
          excerpts: ['Un autre'],
        },
        {
          title: 'Une date qui n’en est pas une',
          site: 'date-fausse.exemple.fr',
          published_date: null,
          excerpts: ['Encore un'],
        },
      ],
    });
  });

  it('returns an empty list when Staan has no result for the query', async () => {
    const { server, staan } = await startTheServer();
    staan.changeAnswer({ status: 200, body: { web: { results: [] } } });

    const report = readReport(await server.callTool('search_web', { query: 'zzzzqqqq' }));

    expect(report).toEqual({ market: 'fr-fr', results: [] });
  });

  it('searches for a query of 400 characters, the longest that Staan takes', async () => {
    const { server, staan } = await startTheServer();
    const query = 'a'.repeat(400);

    await server.callTool('search_web', { query });

    expect(readRequest(staan).query).toMatchObject({ q: query });
  });
});

describe('the web server, when it cannot search the web', () => {
  // Staan does not document the status that it answers with once the credits are spent, so every
  // error status is told, whichever it is.
  it.each([400, 401, 402, 403, 410, 429, 500, 503])(
    'tells the status that Staan answers with, and not what it said with it: HTTP %i',
    async (status) => {
      const { server, staan } = await startTheServer();
      staan.changeAnswer({ status, body: { error: `The key ${KEY} is not accepted` } });

      const result = await server.callTool('search_web', { query: 'résultats élections' });

      expect(result).toEqual({
        ok: true,
        content: `Error: Staan answered HTTP ${String(status)}.`,
      });
    },
  );

  it('tells that Staan answered something other than JSON', async () => {
    const { server, staan } = await startTheServer();
    staan.changeAnswer({
      status: 200,
      bytes: new TextEncoder().encode('<html>Bad gateway</html>'),
      contentType: 'text/html',
    });

    expect(await server.callTool('search_web', { query: 'résultats élections' })).toEqual({
      ok: true,
      content: 'Error: Staan did not answer with JSON.',
    });
  });

  it.each([
    ['nothing', {}],
    ['no web results', { search_id: 'search-1', web: {} }],
    ['results that are not a list', { web: { results: 'none' } }],
  ])('tells that Staan gave no results to read, when it answers %s', async (_, body) => {
    const { server, staan } = await startTheServer();
    staan.changeAnswer({ status: 200, body });

    expect(await server.callTool('search_web', { query: 'résultats élections' })).toEqual({
      ok: true,
      content: 'Error: Staan gave no results to read.',
    });
  });

  it('tells that Staan is not there to answer', async () => {
    const { server, staan } = await startTheServer();
    await staan.close();

    const result = await server.callTool('search_web', { query: 'résultats élections' });

    expect(result.ok && result.content).toMatch(/^Error: Staan did not answer: /);
  });

  it.each([
    ['no query', {}],
    ['a blank query', { query: '  ' }],
    ['a query that is not a text', { query: 42 }],
    ['a query of 401 characters', { query: 'a'.repeat(401) }],
  ])('refuses %s, and asks Staan nothing', async (_, args) => {
    const { server, staan } = await startTheServer();

    expect(await server.callTool('search_web', args)).toEqual({
      ok: true,
      content: 'Error: query must be the keywords to search for, up to 400 characters.',
    });
    expect(staan.requests).toEqual([]);
  });

  it('gives up on Staan before the limit of the call, so that the model reads why', async () => {
    const { server, staan } = await startTheServer({ [TOOL_TIMEOUT_ENV]: '1000' });
    staan.changeAnswer('no answer');

    const result = await server.callTool(
      'search_web',
      { query: 'résultats élections' },
      { timeoutMs: 1_000 },
    );

    expect(result.ok && result.content).toMatch(/^Error: Staan did not answer: /);
  });

  it('waits for a slow Staan, as long as the limit of the call allows', async () => {
    const { server, staan } = await startTheServer({ [TOOL_TIMEOUT_ENV]: '3000' });
    staan.changeAnswer(makeSlowAnswer(ANSWER_FOR_AN_ELECTION, 1_000));

    const result = await server.callTool(
      'search_web',
      { query: 'résultats élections' },
      { timeoutMs: 3_000 },
    );

    expect(readReport(result)).toMatchObject({ market: 'fr-fr', results: [{}, {}] });
  });
});

describe('the web server, with its key', () => {
  it('says nothing of it when Staan answers with an error that echoes it', async () => {
    const host = await startFakeHttpServer({
      status: 401,
      body: { error: 'INVALID_CREDENTIALS', message: `Unknown key ${KEY}` },
    });

    const said = await callAndHearAll(host);

    expect(said).toContain('answered HTTP 401');
    expect(said).not.toContain(KEY);
  });

  it('says nothing of it when Staan cannot be reached', async () => {
    const host = await startFakeHttpServer({ status: 200, body: {} });
    await host.close();

    const said = await callAndHearAll(host);

    expect(said).toContain('did not answer');
    expect(said).not.toContain(KEY);
  });
});
