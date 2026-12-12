import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChatMessage } from '../conversation/ports.ts';
import { makeOpenAiChatModel, type OpenAiChatModel } from './openai-chat-model.ts';

interface ApiRequest {
  /** "METHOD /path" */
  readonly route: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

interface FakeApi {
  readonly url: string;
  readonly requests: ApiRequest[];
  /** The headers of each request. */
  readonly headers: IncomingHttpHeaders[];
}

/** What the fake API answers: a status and a JSON body, or nothing at all. */
type FakeAnswer = { readonly status: number; readonly body: object } | 'no answer';

const QUESTION: readonly ChatMessage[] = [
  { role: 'system', content: 'Tu es Beni.' },
  { role: 'user', content: 'Qui es-tu ?' },
];

/** A hash as long as the one LiteLLM gives of a rejected key. */
const KEY_HASH = 'e748b48288c01e1e776ae4db36dd8c965c9fcdd25e17f888f83f3cde48c23e2b';

const runningApis: Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(runningApis.splice(0).map((server) => closeApi(server)));
});

describe('a chat model behind an OpenAI-compatible API', () => {
  it('asks for the next message with the reasoning off, and returns its text', async () => {
    const api = await startFakeApi({
      status: 200,
      body: { choices: [{ index: 0, message: { role: 'assistant', content: 'Je suis Beni.' } }] },
    });

    const reply = await makeModel(api).complete(QUESTION);

    expect(reply).toEqual({ ok: true, text: 'Je suis Beni.' });
    expect(api.requests).toEqual([
      {
        route: 'POST /v1/chat/completions',
        authorization: 'Bearer test-key',
        body: {
          model: 'qwen3.8-scaleway',
          messages: QUESTION,
          reasoning_effort: 'none',
          max_completion_tokens: 300,
        },
      },
    ]);
  });

  it('sends and prints nothing from the OpenAI variables of the shell', async () => {
    vi.stubEnv('OPENAI_ADMIN_KEY', 'sk-admin-from-the-shell');
    vi.stubEnv('OPENAI_ORG_ID', 'org-from-the-shell');
    vi.stubEnv('OPENAI_PROJECT_ID', 'proj-from-the-shell');
    vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'X-Proxy-Key: from-the-shell');
    vi.stubEnv('OPENAI_LOG', 'debug');
    const printed = (['debug', 'info', 'warn', 'error', 'log'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    const api = await startFakeApi({
      status: 200,
      body: { choices: [{ index: 0, message: { role: 'assistant', content: 'Bonjour.' } }] },
    });

    expect(await makeModel(api).complete(QUESTION)).toEqual({ ok: true, text: 'Bonjour.' });
    expect(api.requests[0]?.authorization).toBe('Bearer test-key');
    expect(JSON.stringify(api.headers)).not.toContain('from-the-shell');
    for (const print of printed) {
      expect(print).not.toHaveBeenCalled();
    }
  });

  it('reports a refusal, without the parts of the key that the proxy echoes', async () => {
    const api = await startFakeApi({
      status: 401,
      body: {
        error: {
          message:
            'Authentication Error, Invalid proxy server token passed. Received API Key = ' +
            `sk-...WXYZ, Key Hash (Token) =${KEY_HASH}. Unable to find token in cache`,
          code: '401',
        },
      },
    });

    const reply = await makeModel(api).complete(QUESTION);

    expect(reply.ok).toBe(false);
    const error = reply.ok ? '' : reply.error;
    expect(error).toContain('401 Authentication Error');
    expect(error).not.toContain('WXYZ');
    expect(error).not.toContain(KEY_HASH);
  });

  it('gives up on a model that does not answer in time', async () => {
    const api = await startFakeApi('no answer');

    const reply = await makeModel(api, { timeoutMs: 200 }).complete(QUESTION);

    expect(reply).toEqual({ ok: false, error: 'the model did not answer within 0.2 s' });
  });

  it('reports an answer without text', async () => {
    const api = await startFakeApi({ status: 200, body: { choices: [] } });

    expect(await makeModel(api).complete(QUESTION)).toEqual({
      ok: false,
      error: 'the model sent no text',
    });
  });

  it('lists the models the API serves', async () => {
    const api = await startFakeApi({
      status: 200,
      body: {
        object: 'list',
        data: [
          { id: 'qwen3.8-scaleway', object: 'model' },
          { id: 'gemma-4-26b', object: 'model' },
        ],
      },
    });

    expect(await makeModel(api).fetchServedModels()).toEqual({
      ok: true,
      ids: ['qwen3.8-scaleway', 'gemma-4-26b'],
    });
    expect(api.requests.map((request) => request.route)).toEqual(['GET /v1/models']);
  });
});

function makeModel(api: FakeApi, options: { readonly timeoutMs?: number } = {}): OpenAiChatModel {
  return makeOpenAiChatModel({
    baseUrl: `${api.url}/v1`,
    model: 'qwen3.8-scaleway',
    apiKey: 'test-key',
    timeoutMs: options.timeoutMs ?? 5_000,
  });
}

/** An API that records each request, then answers every one the same way. */
async function startFakeApi(answer: FakeAnswer): Promise<FakeApi> {
  const requests: ApiRequest[] = [];
  const headers: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => {
    headers.push(request.headers);
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      requests.push({
        route: `${request.method ?? ''} ${request.url ?? ''}`,
        authorization: request.headers.authorization ?? null,
        body: text === '' ? null : (JSON.parse(text) as unknown),
      });
      if (answer !== 'no answer') {
        response.writeHead(answer.status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(answer.body));
      }
    });
  });
  runningApis.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the fake API has no port');
  }
  return { url: `http://127.0.0.1:${String(address.port)}`, requests, headers };
}

/** Resolves once the API no longer listens, dropping the requests it never answered. */
function closeApi(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
}
