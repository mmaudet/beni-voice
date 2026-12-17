import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeFakeHttpServers, startFakeHttpServer } from '../adapters/fake-http-server.ts';
import type { ProbeRound } from './probe-log.ts';
import { describeProbeFailure, probeRound, probeTarget, runProbes } from './probe-requests.ts';
import type { ProbeId, ProbeTarget } from './probe-targets.ts';

afterEach(closeFakeHttpServers);

const TIMEOUT_MS = 2_000;

function makeTarget(id: ProbeId, url: string, userAgent: string | null = null): ProbeTarget {
  return { id, label: id, url, userAgent };
}

/** The headers of a request that sets none, as Node sends it, to compare a probe's with. */
async function readBareHeaders(): Promise<Record<string, string | string[] | undefined>> {
  const bare = await startFakeHttpServer({ status: 200, body: {} });
  await fetch(bare.url);
  return { ...bare.headers[0] };
}

/** The names of the headers, in an order that does not depend on how they were sent. */
function listNames(headers: Readonly<Record<string, unknown>> | undefined): string[] {
  return Object.keys(headers ?? {}).toSorted();
}

describe('a probe of a service', () => {
  it.each([200, 204, 401, 404, 429, 503])(
    'gives the status that the service answers: %i',
    async (status) => {
      const server = await startFakeHttpServer({ status, body: {} });

      const result = await probeTarget(makeTarget('llm', `${server.url}/v1/models`), TIMEOUT_MS);

      expect(result).toEqual({ id: 'llm', status, error: null });
    },
  );

  it('asks the address with a GET and sets no header: it sends what Node sends, with no key', async () => {
    const bare = await readBareHeaders();
    const server = await startFakeHttpServer({ status: 401, body: {} });

    await probeTarget(makeTarget('llm', `${server.url}/v1/models`), TIMEOUT_MS);

    expect(server.requests.map((request) => request.route)).toEqual(['GET /v1/models']);
    const [headers] = server.headers;
    expect(listNames(headers)).toEqual(listNames(bare));
    expect(headers?.['user-agent']).toBe(bare['user-agent']);
  });

  it('sets the User-Agent of its target, when it has one, and no other header', async () => {
    const bare = await readBareHeaders();
    const server = await startFakeHttpServer({ status: 200, body: {} });

    await probeTarget(
      makeTarget('weather', server.url, 'an-app/1.0 https://app.example'),
      TIMEOUT_MS,
    );

    const [headers] = server.headers;
    expect(headers?.['user-agent']).toBe('an-app/1.0 https://app.example');
    expect(listNames(headers)).toEqual(listNames(bare));
  });

  it('does not follow a redirect: its status says that the service is there', async () => {
    const server = await startFakeHttpServer({
      routes: {
        'GET /api': { status: 307, body: {}, headers: { Location: '/api/' } },
        'GET /api/': { status: 200, body: {} },
      },
    });

    const result = await probeTarget(makeTarget('gradium', `${server.url}/api`), TIMEOUT_MS);

    expect(result.status).toBe(307);
    expect(server.requests.map((request) => request.route)).toEqual(['GET /api']);
  });

  it('has no status and says "timeout" when the service does not answer in time', async () => {
    const server = await startFakeHttpServer('no answer');

    const result = await probeTarget(makeTarget('web', server.url), 100);

    expect(result).toEqual({ id: 'web', status: null, error: 'timeout' });
  });

  it('has no status and says the code of the error when the connection fails', async () => {
    const server = await startFakeHttpServer({ status: 200, body: {} });
    await server.close();

    const result = await probeTarget(makeTarget('chat', server.url), TIMEOUT_MS);

    expect(result).toEqual({ id: 'chat', status: null, error: 'ECONNREFUSED' });
  });
});

describe('why a probe got no answer', () => {
  it('is "timeout" for a probe that ran out of time', () => {
    expect(describeProbeFailure(new DOMException('The operation timed out.', 'TimeoutError'))).toBe(
      'timeout',
    );
  });

  it('is the code of the error that fetch failed with', () => {
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND gateway.example'), {
      code: 'ENOTFOUND',
    });

    expect(describeProbeFailure(new TypeError('fetch failed', { cause }))).toBe('ENOTFOUND');
  });

  it.each([
    ['an error without a cause', new TypeError('fetch failed')],
    ['a cause without a code', new TypeError('fetch failed', { cause: new Error('odd') })],
    ['something that is not an error', 'odd'],
  ])('is just "error" for %s', (_, failure) => {
    expect(describeProbeFailure(failure)).toBe('error');
  });
});

describe('a round of probes', () => {
  it('has the time and the load as it begins, and a probe for each service, in order', async () => {
    const [first, second] = await Promise.all([
      startFakeHttpServer({ status: 401, body: {} }),
      startFakeHttpServer({ status: 200, body: {} }),
    ]);

    const round = await probeRound([makeTarget('llm', first.url), makeTarget('chat', second.url)], {
      timeoutMs: TIMEOUT_MS,
      now: () => 1_765_974_065_000,
      readLoad: () => 8.75,
    });

    expect(round).toEqual({
      at: 1_765_974_065_000,
      load: 8.75,
      probes: [
        { id: 'llm', status: 401, error: null },
        { id: 'chat', status: 200, error: null },
      ],
    });
  });

  it('probes the services at once: one that does not answer holds up none of the others', async () => {
    const [slow, quick] = await Promise.all([
      startFakeHttpServer({ status: 401, body: {} }),
      startFakeHttpServer({ status: 200, body: {} }),
    ]);
    const release = slow.holdNextAnswer();

    const round = probeRound([makeTarget('llm', slow.url), makeTarget('chat', quick.url)], {
      timeoutMs: TIMEOUT_MS,
      now: () => 0,
      readLoad: () => 0,
    });

    await vi.waitFor(() => {
      expect(quick.requests).toHaveLength(1);
      expect(slow.requests).toHaveLength(1);
    });
    release();
    expect((await round).probes.map((probe) => probe.status)).toEqual([401, 200]);
  });
});

describe('the rounds of probes', () => {
  const noTime = { timeoutMs: TIMEOUT_MS, now: () => Date.now(), readLoad: () => 1 };

  it('start an interval apart, and are given as each one ends, until the signal aborts', async () => {
    const server = await startFakeHttpServer({ status: 401, body: {} });
    const stop = new AbortController();
    const rounds: ProbeRound[] = [];

    await runProbes([makeTarget('llm', server.url)], {
      ...noTime,
      intervalMs: 40,
      signal: stop.signal,
      onRound: (round) => {
        rounds.push(round);
        if (rounds.length === 3) {
          stop.abort();
        }
      },
    });

    expect(rounds).toHaveLength(3);
    expect(server.requests).toHaveLength(3);
    expect((rounds[1]?.at ?? 0) - (rounds[0]?.at ?? 0)).toBeGreaterThanOrEqual(35);
    expect((rounds[2]?.at ?? 0) - (rounds[1]?.at ?? 0)).toBeGreaterThanOrEqual(35);
  });

  it('drop the round that the signal cuts short', async () => {
    const server = await startFakeHttpServer({ status: 401, body: {} });
    const release = server.holdNextAnswer();
    const stop = new AbortController();
    const rounds: ProbeRound[] = [];

    const running = runProbes([makeTarget('llm', server.url)], {
      ...noTime,
      intervalMs: 40,
      signal: stop.signal,
      onRound: (round) => rounds.push(round),
    });
    await vi.waitFor(() => {
      expect(server.requests).toHaveLength(1);
    });
    stop.abort();
    release();
    await running;

    expect(rounds).toEqual([]);
  });

  it('are not started when the signal has aborted already', async () => {
    const server = await startFakeHttpServer({ status: 401, body: {} });

    await runProbes([makeTarget('llm', server.url)], {
      ...noTime,
      intervalMs: 40,
      signal: AbortSignal.abort(),
      onRound: () => {
        throw new Error('no round was due');
      },
    });

    expect(server.requests).toEqual([]);
  });
});
