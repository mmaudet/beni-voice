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
import { API_KEY_ENV, LANGUAGE_ENV } from '../server-env.ts';
import { readReport, readRequest } from './test-tool-calls.ts';
import { STAAN_URL_ENV } from './web-settings.ts';

const WEB_SERVER = fileURLToPath(new URL('web-server.ts', import.meta.url));

const KEY = 'fake-staan-key';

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
});
