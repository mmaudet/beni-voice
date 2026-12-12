import { APIConnectionTimeoutError, APIError, OpenAI } from 'openai';

import type { ChatModel, ChatReply } from '../conversation/ports.ts';
import { describeError } from '../errors.ts';

/** Beni answers in one to three short sentences; this only stops an answer that runs away. */
const MAX_ANSWER_TOKENS = 300;

export interface OpenAiChatModelSettings {
  /** Base URL of the API, such as https://ai-api.linagora.com/v1. */
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  /** How long a request may take before it counts as failed. */
  readonly timeoutMs: number;
}

export type ServedModels =
  | { readonly ok: true; readonly ids: readonly string[] }
  | { readonly ok: false; readonly error: string };

/** A chat model behind an OpenAI-compatible API, which also lists the models it serves. */
export interface OpenAiChatModel extends ChatModel {
  fetchServedModels(): Promise<ServedModels>;
}

/** The headers beni-voice sends to the API: the client would add others, such as the platform's. */
const SENT_HEADERS: ReadonlySet<string> = new Set(['accept', 'authorization', 'content-type']);

/**
 * Asks with the model's reasoning off, as Qwen reasons by default and that only delays a spoken
 * answer. A failed request is not retried: Beni had better apologize at once.
 *
 * The client would read the shell's OPENAI_* variables, which are meant for other tools: their
 * admin key, organization, project and headers would go to this API, and their log level could
 * print requests in the terminal. None of them is used.
 */
export function makeOpenAiChatModel(settings: OpenAiChatModelSettings): OpenAiChatModel {
  const client = new OpenAI({
    baseURL: settings.baseUrl,
    apiKey: settings.apiKey,
    adminAPIKey: null,
    organization: null,
    project: null,
    logLevel: 'off',
    fetch: fetchWithSentHeadersOnly,
    timeout: settings.timeoutMs,
    maxRetries: 0,
  });
  return {
    complete: async (messages): Promise<ChatReply> => {
      try {
        const completion = await client.chat.completions.create({
          model: settings.model,
          messages: messages.map(({ role, content }) => ({ role, content })),
          reasoning_effort: 'none',
          max_completion_tokens: MAX_ANSWER_TOKENS,
        });
        const text = completion.choices[0]?.message.content ?? null;
        return text === null ? { ok: false, error: 'the model sent no text' } : { ok: true, text };
      } catch (error: unknown) {
        return { ok: false, error: describeApiError(error, settings.timeoutMs) };
      }
    },
    fetchServedModels: async (): Promise<ServedModels> => {
      try {
        const ids: string[] = [];
        for await (const model of client.models.list()) {
          ids.push(model.id);
        }
        return { ok: true, ids };
      } catch (error: unknown) {
        return { ok: false, error: describeApiError(error, settings.timeoutMs) };
      }
    },
  };
}

function fetchWithSentHeadersOnly(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const headers = new Headers(init?.headers);
  for (const name of [...headers.keys()]) {
    if (!SENT_HEADERS.has(name)) {
      headers.delete(name);
    }
  }
  return fetch(input, { ...init, headers });
}

/** Why a request failed, without the parts of the key that a proxy such as LiteLLM echoes. */
function describeApiError(error: unknown, timeoutMs: number): string {
  if (error instanceof APIConnectionTimeoutError) {
    return `the model did not answer within ${String(timeoutMs / 1000)} s`;
  }
  const message = error instanceof APIError ? error.message : describeError(error);
  return message.replace(/sk-[^\s,]*/g, 'sk-…').replace(/\b[0-9a-f]{64}\b/g, '…');
}
