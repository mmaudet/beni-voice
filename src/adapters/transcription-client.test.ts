import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import type { WarmPeriod } from '../conversation/ports.ts';
import { makeTranscriptionClient } from './transcription-client.ts';

interface FakeService {
  readonly url: string;
  /** Each request, as "METHOD /path". */
  readonly requests: string[];
  readonly server: Server;
}

const runningServices: Server[] = [];

afterEach(async () => {
  await Promise.all(runningServices.splice(0).map((server) => closeService(server)));
});

describe('asking the transcription service to stay warm', () => {
  it('posts to its warm route, and reports the warm period it opened', async () => {
    const service = await startFakeService(200, { status: 'warm', seconds: 60 });

    expect(await keepWarm(service.url)).toEqual({ ok: true, opened: true });
    expect(service.requests).toEqual(['POST /warm']);
  });

  it.each([404, 405])(
    'reports no warm period, and no failure, when the service has no warm route (HTTP %i)',
    async (status) => {
      const service = await startFakeService(status, { error: { message: 'not found' } });

      expect(await keepWarm(service.url)).toEqual({ ok: true, opened: false });
    },
  );

  it('reports why the service refused', async () => {
    const service = await startFakeService(500, { error: { message: 'the model is not loaded' } });

    expect(await keepWarm(service.url)).toEqual({ ok: false, error: 'the model is not loaded' });
  });

  it('reports a service that does not answer', async () => {
    const service = await startFakeService(200, {});
    await closeService(service.server);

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

/** A service that answers every request with the given status and JSON body. */
async function startFakeService(
  status: number,
  body: Readonly<Record<string, unknown>>,
): Promise<FakeService> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method ?? ''} ${request.url ?? ''}`);
    response.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
    response.end(JSON.stringify(body));
  });
  runningServices.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the fake service has no port');
  }
  return { url: `http://127.0.0.1:${String(address.port)}`, requests, server };
}

/** Resolves once the service no longer listens, even if it was already closed. */
function closeService(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}
