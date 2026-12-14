import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChatMessage, ChatTool } from '../conversation/ports.ts';
import {
  closeFakeHttpServers,
  type FakeHttpServer,
  startFakeHttpServer,
} from './fake-http-server.ts';
import { makeOpenAiChatModel, type OpenAiChatModel } from './openai-chat-model.ts';

const QUESTION: readonly ChatMessage[] = [
  { role: 'system', content: 'Tu es Beni.' },
  { role: 'user', content: 'Qui es-tu ?' },
];

const AGENDA_TOOL: ChatTool = {
  name: 'twake-dav__get_todays_schedule',
  description: 'Get the events scheduled for today.',
  parameters: { type: 'object', properties: { calendar: { type: 'string' } } },
};

const AGENDA_CALL = { id: 'call-1', name: 'twake-dav__get_todays_schedule', arguments: '{}' };

/** A hash as long as the one LiteLLM gives of a rejected key. */
const KEY_HASH = 'e748b48288c01e1e776ae4db36dd8c965c9fcdd25e17f888f83f3cde48c23e2b';

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await closeFakeHttpServers();
});

describe('a chat model behind an OpenAI-compatible API', () => {
  it('asks for the next message with the reasoning off, and returns its text', async () => {
    const api = await startFakeHttpServer({
      status: 200,
      body: { choices: [{ index: 0, message: { role: 'assistant', content: 'Je suis Beni.' } }] },
    });

    const reply = await makeModel(api).complete(QUESTION, [], 'none');

    expect(reply).toEqual({ ok: true, text: 'Je suis Beni.', toolCalls: [] });
    expect(api.requests).toEqual([
      {
        route: 'POST /v1/chat/completions',
        body: {
          model: 'qwen3.8-scaleway',
          messages: QUESTION,
          reasoning_effort: 'none',
          max_completion_tokens: 120,
          temperature: 0.2,
        },
      },
    ]);
    expect(api.headers.map((headers) => headers.authorization)).toEqual(['Bearer test-key']);
  });

  it('offers the tools, and returns the calls the model asks for', async () => {
    const api = await startFakeHttpServer({
      status: 200,
      body: {
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call-1',
                  type: 'function',
                  function: { name: 'twake-dav__get_todays_schedule', arguments: '{}' },
                },
              ],
            },
          },
        ],
      },
    });

    const reply = await makeModel(api).complete(QUESTION, [AGENDA_TOOL], 'none');

    expect(reply).toEqual({ ok: true, text: '', toolCalls: [AGENDA_CALL] });
    expect(api.requests.map((request) => request.body)).toEqual([
      {
        model: 'qwen3.8-scaleway',
        messages: QUESTION,
        tools: [
          {
            type: 'function',
            function: {
              name: 'twake-dav__get_todays_schedule',
              description: 'Get the events scheduled for today.',
              parameters: { type: 'object', properties: { calendar: { type: 'string' } } },
            },
          },
        ],
        reasoning_effort: 'none',
        max_completion_tokens: 120,
        temperature: 0.2,
      },
    ]);
  });

  it('asks with a low reasoning effort, under a cap that leaves room for the reasoning', async () => {
    const api = await startFakeHttpServer({
      status: 200,
      body: { choices: [{ index: 0, message: { role: 'assistant', content: 'Je suis Beni.' } }] },
    });

    const reply = await makeModel(api).complete(QUESTION, [AGENDA_TOOL], 'low');

    expect(reply).toEqual({ ok: true, text: 'Je suis Beni.', toolCalls: [] });
    expect(api.requests.map((request) => request.body)).toMatchObject([
      { reasoning_effort: 'low', max_completion_tokens: 2000, temperature: 0.2 },
    ]);
  });

  it('sends back the calls of the model with their results', async () => {
    const api = await startFakeHttpServer({
      status: 200,
      body: { choices: [{ index: 0, message: { role: 'assistant', content: 'Rien.' } }] },
    });

    const reply = await makeModel(api).complete(
      [
        ...QUESTION,
        { role: 'assistant', content: '', toolCalls: [AGENDA_CALL] },
        { role: 'tool', toolCallId: 'call-1', content: 'No events today.' },
      ],
      [AGENDA_TOOL],
      'none',
    );

    expect(reply).toEqual({ ok: true, text: 'Rien.', toolCalls: [] });
    expect(api.requests.map((request) => request.body)).toMatchObject([
      {
        messages: [
          ...QUESTION,
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'twake-dav__get_todays_schedule', arguments: '{}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call-1', content: 'No events today.' },
        ],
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
    const api = await startFakeHttpServer({
      status: 200,
      body: { choices: [{ index: 0, message: { role: 'assistant', content: 'Bonjour.' } }] },
    });

    expect(await makeModel(api).complete(QUESTION, [], 'none')).toEqual({
      ok: true,
      text: 'Bonjour.',
      toolCalls: [],
    });
    expect(api.headers.map((headers) => headers.authorization)).toEqual(['Bearer test-key']);
    expect(JSON.stringify(api.headers)).not.toContain('from-the-shell');
    for (const print of printed) {
      expect(print).not.toHaveBeenCalled();
    }
  });

  it('reports a refusal, without the parts of the key that the proxy echoes', async () => {
    const api = await startFakeHttpServer({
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

    const reply = await makeModel(api).complete(QUESTION, [], 'none');

    expect(reply.ok).toBe(false);
    const error = reply.ok ? '' : reply.error;
    expect(error).toContain('401 Authentication Error');
    expect(error).not.toContain('WXYZ');
    expect(error).not.toContain(KEY_HASH);
  });

  // The two forms of LiteLLM's message, with and without the key's last characters.
  it.each([
    'Budget has been exceeded! Key=presenter-team-key (sk-...WXYZ) Current cost: 100.01, Max budget: 100.0',
    'Budget has been exceeded! Key=presenter-team-key Current cost: 100.01, Max budget: 100.0',
  ])(
    'reports an exceeded budget, without the key alias that the proxy names: %s',
    async (message) => {
      const api = await startFakeHttpServer({
        status: 429,
        body: { error: { message, type: 'budget_exceeded', code: '429' } },
      });

      const served = await makeModel(api).fetchServedModels();

      expect(served.ok).toBe(false);
      const error = served.ok ? '' : served.error;
      expect(error).toContain('429 Budget has been exceeded!');
      expect(error).toContain('Max budget: 100.0');
      expect(error).not.toContain('presenter-team-key');
      expect(error).not.toContain('WXYZ');
    },
  );

  it('gives up on a model that does not answer in time', async () => {
    const api = await startFakeHttpServer('no answer');

    const reply = await makeModel(api, { timeoutMs: 200 }).complete(QUESTION, [], 'none');

    expect(reply).toEqual({ ok: false, error: 'the model did not answer within 0.2 s' });
  });

  it('stops waiting for the model as soon as its request is cancelled', async () => {
    const api = await startFakeHttpServer('no answer');
    const cancellation = new AbortController();

    const reply = makeModel(api).complete(QUESTION, [], 'none', cancellation.signal);
    cancellation.abort();

    expect(await reply).toEqual({ ok: false, error: 'the request was cancelled' });
  });

  it('reports an answer without text', async () => {
    const api = await startFakeHttpServer({ status: 200, body: { choices: [] } });

    expect(await makeModel(api).complete(QUESTION, [], 'none')).toEqual({
      ok: false,
      error: 'the model sent no text',
    });
  });

  it('lists the models the API serves', async () => {
    const api = await startFakeHttpServer({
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

function makeModel(
  api: FakeHttpServer,
  options: { readonly timeoutMs?: number } = {},
): OpenAiChatModel {
  return makeOpenAiChatModel({
    baseUrl: `${api.url}/v1`,
    model: 'qwen3.8-scaleway',
    apiKey: 'test-key',
    timeoutMs: options.timeoutMs ?? 5_000,
  });
}
