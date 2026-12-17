import { afterEach, describe, expect, it } from 'vitest';

import {
  closeFakeHttpServers,
  type FakeHttpServer,
  startFakeHttpServer,
} from '../adapters/fake-http-server.ts';
import { makeServiceUrl } from '../http.ts';
import { fetchServiceReply, makeCallLimits } from './service-reading.ts';

afterEach(async () => {
  await closeFakeHttpServers();
});

function fetchReply(service: FakeHttpServer): ReturnType<typeof fetchServiceReply> {
  return fetchServiceReply(
    makeServiceUrl(service.url, 'forecast'),
    { method: 'GET' },
    'the fake service',
    makeCallLimits(new AbortController().signal, 5_000),
  );
}

describe('the reply of a service', () => {
  it('holds the status, the headers and the JSON body of what it answered', async () => {
    const service = await startFakeHttpServer({
      status: 200,
      body: { temperature: 4 },
      headers: { Expires: 'Thu, 17 Dec 2026 04:50:00 GMT' },
    });

    const reply = await fetchReply(service);

    expect(reply.ok && reply.value.status).toBe(200);
    expect(reply.ok && reply.value.headers.get('expires')).toBe('Thu, 17 Dec 2026 04:50:00 GMT');
    expect(reply.ok && reply.value.body).toEqual({ temperature: 4 });
  });

  it('holds an error status as it is, for a call that tells some statuses apart', async () => {
    const service = await startFakeHttpServer({ status: 304, body: null });

    const reply = await fetchReply(service);

    expect(reply.ok && reply.value.status).toBe(304);
    expect(reply.ok && reply.value.body).toBeNull();
  });

  it('is told, with the name of the service, when the service cannot be reached', async () => {
    const service = await startFakeHttpServer({ status: 200, body: {} });
    await service.close();

    const reply = await fetchReply(service);

    expect(!reply.ok && reply.error).toMatch(/^the fake service did not answer: /);
  });
});
