import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import type { Logger, Synthesis } from '../conversation/ports.ts';
import { describeError } from '../errors.ts';
import { isRecord } from '../json.ts';
import { hasWords } from '../text.ts';

/** Where the daemon posts, as its BENI_TTS_URL says. */
export const TTS_ENDPOINT_PATH = '/v1/audio/speech';
const HOST = '127.0.0.1';
// Far more than the 1 to 3 short sentences Beni says.
const MAX_REQUEST_BYTES = 64 * 1024;

export interface TtsEndpointOptions {
  /** The port on 127.0.0.1; 0 takes any free port. */
  readonly port: number;
  /** Renders text with the voice chain. */
  readonly renderSpeech: (text: string) => Promise<Synthesis>;
  readonly logger: Logger;
}

export interface TtsEndpoint {
  /** The URL to give the daemon as BENI_TTS_URL. */
  readonly url: string;
  /**
   * Stops listening, once the requests in flight are answered. A started endpoint always closes,
   * so there is nothing to return.
   */
  close(): Promise<void>;
}

export type TtsEndpointStart =
  | { readonly ok: true; readonly endpoint: TtsEndpoint }
  | { readonly ok: false; readonly error: string };

/** An answer to one request: WAV, or an error in OpenAI's format. */
interface EndpointAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | string;
}

type SpeechRequest =
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string };

/**
 * Serves the oh-my-beni daemon's HTTP TTS contract on 127.0.0.1 only: a POST of JSON with model,
 * voice, input and response_format "wav", maybe with a bearer token, answered with WAV. The audio
 * comes from the voice chain, so the model, the voice and the token are not used.
 */
export async function startTtsEndpoint(options: TtsEndpointOptions): Promise<TtsEndpointStart> {
  const server = createServer((request, response) => {
    serveRequestAndForget(request, response, options);
  });
  const failure = await new Promise<string | null>((resolve) => {
    server.once('error', (error) => {
      resolve(describeError(error));
    });
    server.listen(options.port, HOST, () => {
      resolve(null);
    });
  });
  if (failure !== null) {
    return { ok: false, error: failure };
  }
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : options.port;
  return {
    ok: true,
    endpoint: {
      url: `http://${HOST}:${String(port)}${TTS_ENDPOINT_PATH}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
          server.closeIdleConnections();
        }),
    },
  };
}

/** The daemon reports a request that got no answer, so a failure to answer is only logged. */
function serveRequestAndForget(
  request: IncomingMessage,
  response: ServerResponse,
  options: TtsEndpointOptions,
): void {
  serveRequest(request, response, options).catch((error: unknown) => {
    options.logger.warn('tts_request_failed', { message: describeError(error) });
    response.destroy();
  });
}

async function serveRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: TtsEndpointOptions,
): Promise<void> {
  const started = performance.now();
  const answer = await answerRequest(request, options);
  const length =
    typeof answer.body === 'string' ? Buffer.byteLength(answer.body) : answer.body.byteLength;
  response.writeHead(answer.status, { ...answer.headers, 'Content-Length': String(length) });
  response.end(answer.body);
  options.logger.info('tts_request', {
    status: answer.status,
    durationMs: Math.round(performance.now() - started),
  });
}

async function answerRequest(
  request: IncomingMessage,
  options: TtsEndpointOptions,
): Promise<EndpointAnswer> {
  const path = new URL(request.url ?? '/', `http://${HOST}`).pathname;
  if (path !== TTS_ENDPOINT_PATH) {
    return makeErrorAnswer(404, `nothing is served at ${path}; speech is at ${TTS_ENDPOINT_PATH}`);
  }
  if (request.method !== 'POST') {
    return makeErrorAnswer(405, `${TTS_ENDPOINT_PATH} only takes POST`, { Allow: 'POST' });
  }
  const body = await readBody(request);
  if (body === null) {
    return makeErrorAnswer(413, `the request is over ${String(MAX_REQUEST_BYTES / 1024)} KiB`);
  }
  const speechRequest = parseSpeechRequest(body);
  if (!speechRequest.ok) {
    return makeErrorAnswer(400, speechRequest.error);
  }
  const speech = await options.renderSpeech(speechRequest.text);
  if (!speech.ok) {
    return makeErrorAnswer(500, speech.error);
  }
  return { status: 200, headers: { 'Content-Type': 'audio/wav' }, body: speech.wav };
}

/** Reads the whole body; null when it is over the limit, after reading the rest to drop it. */
async function readBody(request: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_REQUEST_BYTES) {
      chunks.push(chunk);
    }
  }
  return size <= MAX_REQUEST_BYTES ? Buffer.concat(chunks) : null;
}

function parseSpeechRequest(body: Buffer): SpeechRequest {
  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    return { ok: false, error: 'the body must be JSON' };
  }
  if (!isRecord(json)) {
    return { ok: false, error: 'the body must be a JSON object' };
  }
  const { input } = json;
  const format = json.response_format ?? 'wav';
  if (typeof input !== 'string' || !hasWords(input)) {
    return { ok: false, error: '"input" must be the text to speak' };
  }
  if (format !== 'wav') {
    return {
      ok: false,
      error: `"response_format" can only be "wav", not ${JSON.stringify(format)}`,
    };
  }
  return { ok: true, text: input };
}

function makeErrorAnswer(
  status: number,
  message: string,
  headers: Readonly<Record<string, string>> = {},
): EndpointAnswer {
  return {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ error: { message } }),
  };
}
