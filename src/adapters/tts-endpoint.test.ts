import { afterEach, describe, expect, it } from 'vitest';

import type { LogFields, Logger, Synthesis } from '../conversation/ports.ts';
import { isRecord } from '../json.ts';
import { startTtsEndpoint, type TtsEndpoint } from './tts-endpoint.ts';

const WAV = new Uint8Array([82, 73, 70, 70, 1, 2, 3]);

/** The request the oh-my-beni daemon sends, with its default model and voice. */
const DAEMON_REQUEST = {
  model: 'tts-1',
  voice: 'alloy',
  input: 'Bonjour, je suis Beni.',
  response_format: 'wav',
};

const SILENT_LOGGER: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

interface Endpoint {
  readonly endpoint: TtsEndpoint;
  /** The texts the endpoint asked the voice chain to render. */
  readonly rendered: string[];
  readonly logs: { event: string; fields: LogFields }[];
}

const runningEndpoints: TtsEndpoint[] = [];

afterEach(async () => {
  await Promise.all(runningEndpoints.splice(0).map((endpoint) => endpoint.close()));
});

async function startEndpoint(synthesis: Synthesis = { ok: true, wav: WAV }): Promise<Endpoint> {
  const rendered: string[] = [];
  const logs: Endpoint['logs'] = [];
  const started = await startTtsEndpoint({
    port: 0,
    renderSpeech: (text) => {
      rendered.push(text);
      return Promise.resolve(synthesis);
    },
    logger: {
      info: (event, fields = {}) => {
        logs.push({ event, fields });
      },
      warn: (event, fields = {}) => {
        logs.push({ event, fields });
      },
      error: (event, fields = {}) => {
        logs.push({ event, fields });
      },
    },
  });
  if (!started.ok) {
    throw new Error(started.error);
  }
  runningEndpoints.push(started.endpoint);
  return { endpoint: started.endpoint, rendered, logs };
}

function postJson(
  url: string,
  body: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  });
}

/** The message of an error answer, {"error": {"message": "..."}}; empty when there is none. */
async function readErrorMessage(response: Response): Promise<string> {
  const answer: unknown = await response.json();
  const error = isRecord(answer) ? answer.error : null;
  const message = isRecord(error) ? error.message : null;
  return typeof message === 'string' ? message : '';
}

describe("beni-voice's TTS endpoint, for the robot's daemon", () => {
  it("answers the daemon's request with the WAV of the voice chain", async () => {
    const { endpoint, rendered } = await startEndpoint();

    const response = await postJson(endpoint.url, JSON.stringify(DAEMON_REQUEST));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/wav');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(WAV);
    expect(rendered).toEqual(['Bonjour, je suis Beni.']);
  });

  it('accepts a bearer token, which it does not need', async () => {
    const { endpoint } = await startEndpoint();

    const response = await postJson(endpoint.url, JSON.stringify(DAEMON_REQUEST), {
      Authorization: 'Bearer any-token',
    });

    expect(response.status).toBe(200);
  });

  it('listens on 127.0.0.1, at the path the daemon posts to', async () => {
    const { endpoint } = await startEndpoint();

    const url = new URL(endpoint.url);

    expect(url.hostname).toBe('127.0.0.1');
    expect(url.pathname).toBe('/v1/audio/speech');
  });

  it.each([
    { request: 'a body that is not JSON', body: 'input=Bonjour', status: 400 },
    {
      request: 'a request without input',
      body: JSON.stringify({ model: 'tts-1', response_format: 'wav' }),
      status: 400,
    },
    {
      request: 'an input without words',
      body: JSON.stringify({ ...DAEMON_REQUEST, input: ' ... ' }),
      status: 400,
    },
    {
      request: 'a format other than wav',
      body: JSON.stringify({ ...DAEMON_REQUEST, response_format: 'mp3' }),
      status: 400,
    },
    {
      request: 'a body over 64 KiB',
      body: JSON.stringify({ ...DAEMON_REQUEST, input: 'a'.repeat(70_000) }),
      status: 413,
    },
  ])('rejects $request with status $status and a reason', async ({ body, status }) => {
    const { endpoint, rendered } = await startEndpoint();

    const response = await postJson(endpoint.url, body);

    expect(response.status).toBe(status);
    expect(await readErrorMessage(response)).not.toBe('');
    expect(rendered).toEqual([]);
  });

  it('answers 404 on another path, and 405 to another method', async () => {
    const { endpoint } = await startEndpoint();

    const otherPath = await fetch(new URL('/v1/models', endpoint.url));
    const otherMethod = await fetch(endpoint.url);

    expect(otherPath.status).toBe(404);
    expect(otherMethod.status).toBe(405);
    expect(otherMethod.headers.get('allow')).toBe('POST');
  });

  it('answers 500 with the reason when no voice could speak', async () => {
    const { endpoint } = await startEndpoint({
      ok: false,
      error: 'no voice of the chain could speak the text',
    });

    const response = await postJson(endpoint.url, JSON.stringify(DAEMON_REQUEST));

    expect(response.status).toBe(500);
    expect(await readErrorMessage(response)).toBe('no voice of the chain could speak the text');
  });

  it('logs each request without its text', async () => {
    const { endpoint, logs } = await startEndpoint();

    await postJson(endpoint.url, JSON.stringify(DAEMON_REQUEST));

    expect(logs.map((log) => log.event)).toEqual(['tts_request']);
    expect(logs[0]?.fields.status).toBe(200);
    expect(JSON.stringify(logs)).not.toContain('Bonjour');
  });

  it('cannot start on a port that is taken, and frees its port once closed', async () => {
    const { endpoint } = await startEndpoint();
    const port = Number(new URL(endpoint.url).port);

    const taken = await startTtsEndpoint({
      port,
      renderSpeech: () => Promise.resolve({ ok: true, wav: WAV }),
      logger: SILENT_LOGGER,
    });
    await endpoint.close();
    const freed = await startTtsEndpoint({
      port,
      renderSpeech: () => Promise.resolve({ ok: true, wav: WAV }),
      logger: SILENT_LOGGER,
    });
    if (freed.ok) {
      runningEndpoints.push(freed.endpoint);
    }

    expect(taken.ok).toBe(false);
    expect(!taken.ok && taken.error).toContain('EADDRINUSE');
    expect(freed.ok).toBe(true);
  });
});
