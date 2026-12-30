import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Transcription, WarmPeriod } from '../conversation/ports.ts';
import {
  closeFakeHttpServers,
  type FakeHttpServer,
  startFakeHttpServer,
} from './fake-http-server.ts';
import { fetchTranscriptionHealth, makeTranscriptionClient } from './transcription-client.ts';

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

// What the platform's own time limit says when it runs out.
const TIME_RAN_OUT = 'The operation was aborted due to timeout';

// The service takes one request at a time, so a health check or a request for a warm period that
// comes while it runs an idle inference waits for it, as long as the README says that one lasts.
// AbortSignal.timeout counts on the platform's own timers, which the fake clock does not move, so
// these tests read the limit that the client asks for, end it themselves, and wait for none.
describe('the time that the client gives the transcription service to answer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('gives GET /health 10 s', async () => {
    const service = await startFakeHttpServer({ status: 200, body: { status: 'ok' } });
    const limits = makeControlledTimeLimits();

    expect(await fetchTranscriptionHealth(service.url)).toEqual({ ok: true });
    expect(limits.requestedMs).toEqual([10_000]);
  });

  it('reports a health check that gets no answer once its time has run out', async () => {
    const service = await startFakeHttpServer('no answer');
    const limits = makeControlledTimeLimits();

    const health = fetchTranscriptionHealth(service.url);
    await vi.waitFor(() => {
      expect(service.requests).toHaveLength(1);
    });
    limits.runOut();

    expect(await health).toEqual({ ok: false, error: TIME_RAN_OUT });
  });

  it('refuses a health check at once when no service is listening', async () => {
    const service = await startFakeHttpServer({ status: 200, body: { status: 'ok' } });
    await service.close();
    // No limit runs out in this test, so the answer comes from the refused connection.
    makeControlledTimeLimits();

    const health = await fetchTranscriptionHealth(service.url);

    expect(health.ok).toBe(false);
    expect(!health.ok && health.error).toContain('ECONNREFUSED');
  });

  it('gives POST /warm 10 s', async () => {
    const service = await startFakeHttpServer({
      status: 200,
      body: { status: 'warm', seconds: 60 },
    });
    const limits = makeControlledTimeLimits();

    expect(await keepWarm(service.url)).toEqual({ ok: true, opened: true });
    expect(limits.requestedMs).toEqual([10_000]);
  });

  it('reports a request for a warm period that gets no answer once its time has run out', async () => {
    const service = await startFakeHttpServer('no answer');
    const limits = makeControlledTimeLimits();

    const warmPeriod = keepWarm(service.url);
    await vi.waitFor(() => {
      expect(service.requests).toHaveLength(1);
    });
    limits.runOut();

    expect(await warmPeriod).toEqual({
      ok: false,
      error: `the transcription service at ${service.url} did not answer: ${TIME_RAN_OUT}`,
    });
  });

  it('refuses a request for a warm period at once when no service is listening', async () => {
    const service = await startFakeHttpServer({ status: 200, body: {} });
    await service.close();
    // No limit runs out in this test, so the answer comes from the refused connection.
    makeControlledTimeLimits();

    const warmPeriod = await keepWarm(service.url);

    expect(warmPeriod.ok).toBe(false);
    expect(!warmPeriod.ok && warmPeriod.error).toContain('ECONNREFUSED');
  });
});

// The time at which the client sends a transcription request, as the milliseconds since the epoch
// that the service's header counts in.
const SENT_AT_MS = 10_000;
const TRANSCRIPT = 'qui es-tu ?';

describe('learning from a transcription how long it waited for a silent inference', () => {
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
});

describe('learning from a transcription how much memory came back', () => {
  // Each figure of each metric differs from the others, so that a figure read from the wrong
  // parameter, or from the wrong metric, shows.
  const WHILE_THE_SILENT_INFERENCE_RAN =
    'process-page-ins=3;process-minor-faults=310;host-swap-ins=1200;host-decompressions=40210';
  const WHILE_THE_REQUEST_WAS_TAKEN =
    'process-page-ins=0;process-minor-faults=9;host-swap-ins=14;host-decompressions=380';

  it('gives what came back while the silent inference ran, and while the request was taken', async () => {
    const service = await startServiceTelling(
      `silent-inference;dur=61.4;started-at=9970.2;${WHILE_THE_SILENT_INFERENCE_RAN}, ` +
        `transcription;${WHILE_THE_REQUEST_WAS_TAKEN}`,
    );

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: {
        waitedMs: 32,
        lastedMs: 61,
        failed: false,
        memoryBroughtBack: {
          processPageIns: 3,
          processMinorFaults: 310,
          hostSwapIns: 1200,
          hostDecompressions: 40_210,
        },
      },
      memoryBroughtBack: {
        processPageIns: 0,
        processMinorFaults: 9,
        hostSwapIns: 14,
        hostDecompressions: 380,
      },
    });
  });

  it('gives what came back until a silent inference failed, with the failure', async () => {
    const service = await startServiceTelling(
      `silent-inference;dur=61.4;started-at=9970.2;${WHILE_THE_SILENT_INFERENCE_RAN};desc="failed"`,
    );

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: {
        waitedMs: 32,
        lastedMs: 61,
        failed: true,
        memoryBroughtBack: {
          processPageIns: 3,
          processMinorFaults: 310,
          hostSwapIns: 1200,
          hostDecompressions: 40_210,
        },
      },
      memoryBroughtBack: null,
    });
  });

  it('gives what came back while the request was taken when no silent inference came before it', async () => {
    const service = await startServiceTelling(`transcription;${WHILE_THE_REQUEST_WAS_TAKEN}`);

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: null,
      memoryBroughtBack: {
        processPageIns: 0,
        processMinorFaults: 9,
        hostSwapIns: 14,
        hostDecompressions: 380,
      },
    });
  });

  it('leaves out the figures that the service does not give, as it does when the system gives none', async () => {
    const service = await startServiceTelling(
      'silent-inference;dur=61.4;started-at=9970.2;process-page-ins=3;process-minor-faults=310, ' +
        'transcription;process-minor-faults=9',
    );

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: {
        waitedMs: 32,
        lastedMs: 61,
        failed: false,
        memoryBroughtBack: {
          processPageIns: 3,
          processMinorFaults: 310,
          hostSwapIns: null,
          hostDecompressions: null,
        },
      },
      memoryBroughtBack: {
        processPageIns: null,
        processMinorFaults: 9,
        hostSwapIns: null,
        hostDecompressions: null,
      },
    });
  });

  it('leaves out a figure that is no count, and keeps the others', async () => {
    const service = await startServiceTelling(
      'transcription;process-page-ins=many;process-minor-faults=-3;host-swap-ins=1.5;' +
        'host-decompressions=380',
    );

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: null,
      memoryBroughtBack: {
        processPageIns: null,
        processMinorFaults: null,
        hostSwapIns: null,
        hostDecompressions: 380,
      },
    });
  });

  it.each([
    ['a transcription metric with no parameter', 'transcription'],
    ['a transcription metric with a duration only', 'transcription;dur=120.5'],
    ['a transcription metric with no count', 'transcription;process-page-ins=many'],
    ['no figure for the memory in the metrics that it gives', 'total;dur=120.5, cache;desc="hit"'],
  ])('gives no figures for %s', async (_, header) => {
    const service = await startServiceTelling(header);

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: null,
      memoryBroughtBack: null,
    });
  });

  it('gives no figure for a silent inference whose wait it cannot work out, whatever the metric tells of memory', async () => {
    const service = await startServiceTelling(
      `silent-inference;dur=fast;started-at=9970.2;${WHILE_THE_SILENT_INFERENCE_RAN}, ` +
        `transcription;${WHILE_THE_REQUEST_WAS_TAKEN}`,
    );

    expect(await transcribe(service.url)).toStrictEqual({
      ok: true,
      text: TRANSCRIPT,
      silentInference: null,
      memoryBroughtBack: {
        processPageIns: 0,
        processMinorFaults: 9,
        hostSwapIns: 14,
        hostDecompressions: 380,
      },
    });
  });
});

/**
 * Replaces AbortSignal.timeout, which the client calls to limit a request, with limits that run out
 * when the test says so, and notes how many milliseconds each call asked for.
 */
function makeControlledTimeLimits(): {
  readonly requestedMs: readonly number[];
  runOut: () => void;
} {
  const requestedMs: number[] = [];
  const limits: AbortController[] = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => {
    requestedMs.push(milliseconds);
    const limit = new AbortController();
    limits.push(limit);
    return limit.signal;
  });
  return {
    requestedMs,
    runOut: () => {
      for (const limit of limits) {
        limit.abort(new DOMException(TIME_RAN_OUT, 'TimeoutError'));
      }
    },
  };
}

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

async function keepWarm(url: string): Promise<WarmPeriod> {
  const session = new AbortController();
  try {
    return await makeTranscriptionClient({ url, signal: session.signal }).keepWarm();
  } finally {
    session.abort();
  }
}
