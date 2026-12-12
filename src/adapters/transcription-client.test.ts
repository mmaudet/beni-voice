import { afterEach, describe, expect, it } from 'vitest';

import type { WarmPeriod } from '../conversation/ports.ts';
import { closeFakeHttpServers, startFakeHttpServer } from './fake-http-server.ts';
import { makeTranscriptionClient } from './transcription-client.ts';

afterEach(closeFakeHttpServers);

describe('asking the transcription service to stay warm', () => {
  it('posts to its warm route, and reports the warm period it opened', async () => {
    const service = await startFakeHttpServer({
      status: 200,
      body: { status: 'warm', seconds: 60 },
    });

    expect(await keepWarm(service.url)).toEqual({ ok: true, opened: true });
    expect(service.requests.map((request) => request.route)).toEqual(['POST /warm']);
  });

  it.each([404, 405])(
    'reports no warm period, and no failure, when the service has no warm route (HTTP %i)',
    async (status) => {
      const service = await startFakeHttpServer({
        status,
        body: { error: { message: 'not found' } },
      });

      expect(await keepWarm(service.url)).toEqual({ ok: true, opened: false });
    },
  );

  it('reports why the service refused', async () => {
    const service = await startFakeHttpServer({
      status: 500,
      body: { error: { message: 'the model is not loaded' } },
    });

    expect(await keepWarm(service.url)).toEqual({ ok: false, error: 'the model is not loaded' });
  });

  it('reports a service that does not answer', async () => {
    const service = await startFakeHttpServer({ status: 200, body: {} });
    await service.close();

    const warmPeriod = await keepWarm(service.url);

    expect(warmPeriod.ok).toBe(false);
    expect(!warmPeriod.ok && warmPeriod.error).toContain(
      `the transcription service at ${service.url} did not answer`,
    );
  });
});

async function keepWarm(url: string): Promise<WarmPeriod> {
  const session = new AbortController();
  try {
    return await makeTranscriptionClient({ url, signal: session.signal }).keepWarm();
  } finally {
    session.abort();
  }
}
