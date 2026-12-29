import { afterEach, describe, expect, it } from 'vitest';

import type { Transcription, WarmPeriod } from '../conversation/ports.ts';
import {
  closeFakeHttpServers,
  type FakeHttpServer,
  startFakeHttpServer,
} from './fake-http-server.ts';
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

describe('learning from a transcription how long it waited for a silent inference', () => {
  // The time at which the client sends the request, as the milliseconds since the epoch that the
  // service's header counts in.
  const SENT_AT_MS = 10_000;
  const TRANSCRIPT = 'qui es-tu ?';

  it('works out the wait and the duration of a silent inference that was running as the request came', async () => {
    // It began 29.8 ms before the request and lasted 61.4 ms, so it ended 31.6 ms after it.
    const service = await startServiceTelling('silent-inference;dur=61.4;started-at=9970.2');

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: { waitedMs: 32, lastedMs: 61, failed: false, memoryBroughtBack: null },
      memoryBroughtBack: null,
    });
  });

  it('gives a wait of 0 for a silent inference that was over when the request was sent', async () => {
    // It ended at 9861.4, 138.6 ms before the request.
    const service = await startServiceTelling('silent-inference;dur=61.4;started-at=9800.0');

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: { waitedMs: 0, lastedMs: 61, failed: false, memoryBroughtBack: null },
      memoryBroughtBack: null,
    });
  });

  it('gives the whole silent inference as the wait when it began after the request was sent', async () => {
    // The service was busy with another request, so it began 40 ms after this one was sent.
    const service = await startServiceTelling('silent-inference;dur=61.4;started-at=10040.0');

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: { waitedMs: 61, lastedMs: 61, failed: false, memoryBroughtBack: null },
      memoryBroughtBack: null,
    });
  });

  it('tells that the silent inference that the request waited for failed', async () => {
    // As the first test: it began 29.8 ms before the request, and failed 61.4 ms after it began.
    const service = await startServiceTelling(
      'silent-inference;dur=61.4;started-at=9970.2;desc="failed"',
    );

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: { waitedMs: 32, lastedMs: 61, failed: true, memoryBroughtBack: null },
      memoryBroughtBack: null,
    });
  });

  it('tells that a silent inference failed, and that the request waited for none of it, when it failed before the request', async () => {
    const service = await startServiceTelling(
      'silent-inference;dur=61.4;started-at=9800.0;desc="failed"',
    );

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: { waitedMs: 0, lastedMs: 61, failed: true, memoryBroughtBack: null },
      memoryBroughtBack: null,
    });
  });

  it('takes no other description for a failure', async () => {
    const service = await startServiceTelling(
      'silent-inference;desc="slow";dur=61.4;started-at=9970.2',
    );

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: { waitedMs: 32, lastedMs: 61, failed: false, memoryBroughtBack: null },
      memoryBroughtBack: null,
    });
  });

  it('finds the metric among the others that a service gives', async () => {
    const service = await startServiceTelling(
      'total;dur=120.5, silent-inference;dur=61.4;started-at=9970.2, cache;desc="hit, then miss"',
    );

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: { waitedMs: 32, lastedMs: 61, failed: false, memoryBroughtBack: null },
      memoryBroughtBack: null,
    });
  });

  it('gives only the transcript when the service sends no Server-Timing header', async () => {
    const service = await startFakeHttpServer({ status: 200, body: { text: TRANSCRIPT } });

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: null,
      memoryBroughtBack: null,
    });
  });

  it('gives only the transcript when the service tells of other things than a silent inference', async () => {
    const service = await startServiceTelling('total;dur=120.5, cache;desc="hit"');

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: null,
      memoryBroughtBack: null,
    });
  });

  it.each([
    ['no start', 'silent-inference;dur=61.4'],
    ['no duration', 'silent-inference;started-at=9970.2'],
    ['no parameter', 'silent-inference'],
    ['a duration that is no number', 'silent-inference;dur=fast;started-at=9970.2'],
    ['a negative duration', 'silent-inference;dur=-5;started-at=9970.2'],
  ])('gives only the transcript when the metric has %s', async (_, header) => {
    const service = await startServiceTelling(header);

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: null,
      memoryBroughtBack: null,
    });
  });

  function startServiceTelling(serverTiming: string): Promise<FakeHttpServer> {
    return startFakeHttpServer({
      status: 200,
      body: { text: TRANSCRIPT },
      headers: { 'Server-Timing': serverTiming },
    });
  }

  async function transcribe(url: string): Promise<Transcription> {
    const session = new AbortController();
    try {
      return await makeTranscriptionClient({
        url,
        signal: session.signal,
        now: () => SENT_AT_MS,
      }).transcribe(new Uint8Array([1, 2, 3]), 'fr');
    } finally {
      session.abort();
    }
  }
});

async function keepWarm(url: string): Promise<WarmPeriod> {
  const session = new AbortController();
  try {
    return await makeTranscriptionClient({ url, signal: session.signal }).keepWarm();
  } finally {
    session.abort();
  }
}
