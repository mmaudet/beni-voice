import { APIConnectionTimeoutError, APIError, APIUserAbortError, OpenAI } from 'openai';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';

import type {
  ChatMessage,
  ChatModel,
  ChatReply,
  ChatTool,
  ReasoningEffort,
} from '../conversation/ports.ts';
import { describeError, describeTimeout } from '../errors.ts';

/**
 * Beni says at most 200 characters, which should take about 60 tokens in French: the cap of a
 * call without reasoning, as after the tools, stops an answer that runs away at about twice that,
 * and Beni leaves out the sentence it stops in. The reasoning counts against the cap too, so a
 * call that reasons has room for it.
 */
const MAX_COMPLETION_TOKENS: Readonly<Record<ReasoningEffort, number>> = { none: 120, low: 2000 };

/** At the API's default, Qwen sometimes invented an agenda it had not read, or said answers twice. */
const TEMPERATURE = 0.2;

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
 * Asks with the reasoning effort it is given, low or none: Qwen reasons at length by default, which
 * delays a spoken answer. A failed request is not retried: Beni had better apologize at once.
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
    complete: async (messages, tools, reasoningEffort, signal): Promise<ChatReply> => {
      try {
        const completion = await client.chat.completions.create(
          {
            model: settings.model,
            messages: messages.map(toMessageParam),
            // An empty list of tools is not valid for every OpenAI-compatible API.
            ...(tools.length === 0 ? {} : { tools: tools.map(toToolParam) }),
            reasoning_effort: reasoningEffort,
            max_completion_tokens: MAX_COMPLETION_TOKENS[reasoningEffort],
            temperature: TEMPERATURE,
          },
          { signal },
        );
        const message = completion.choices[0]?.message;
        const toolCalls = (message?.tool_calls ?? []).flatMap((call) =>
          call.type === 'function'
            ? [{ id: call.id, name: call.function.name, arguments: call.function.arguments }]
            : [],
        );
        const text = message?.content ?? null;
        if (text === null && toolCalls.length === 0) {
          return { ok: false, error: 'the model sent no text' };
        }
        return { ok: true, text: text ?? '', toolCalls };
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

function toMessageParam(message: ChatMessage): ChatCompletionMessageParam {
  switch (message.role) {
    case 'system':
    case 'user':
      return { role: message.role, content: message.content };
    case 'assistant':
      return message.toolCalls.length === 0
        ? { role: 'assistant', content: message.content }
        : {
            role: 'assistant',
            // The API expects no content beside the calls, rather than an empty one.
            content: message.content === '' ? null : message.content,
            tool_calls: message.toolCalls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            })),
          };
    case 'tool':
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
  }
}

function toToolParam(tool: ChatTool): ChatCompletionTool {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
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

/**
 * Why a request failed, without the key's alias or the parts of the key that a proxy such as
 * LiteLLM echoes. Over budget, LiteLLM names the key as in "Key=alias (sk-...abcd) Current cost".
 */
function describeApiError(error: unknown, timeoutMs: number): string {
  if (error instanceof APIConnectionTimeoutError) {
    return `the model ${describeTimeout(timeoutMs)}`;
  }
  if (error instanceof APIUserAbortError) {
    return 'the request was cancelled';
  }
  const message = error instanceof APIError ? error.message : describeError(error);
  return message
    .replace(/\bKey=.*?(?= \(sk-| Current cost|$)/gs, 'Key=…')
    .replace(/sk-[^\s,]*/g, 'sk-…')
    .replace(/\b[0-9a-f]{64}\b/g, '…');
}
