import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

import { encodeWav, WAV_HEADER_BYTES } from '../audio/wav.ts';

/** A request the fake server received. */
export interface RecordedRequest {
  /** The method and path, such as "POST /api/safety". */
  readonly route: string;
  /** The JSON body, or null when the request has none, or another kind, such as a form. */
  readonly body: unknown;
}

/** A piece of a streamed body, sent once so many milliseconds have passed since the one before. */
export interface FakePiece {
  readonly afterMs: number;
  readonly bytes: Uint8Array;
}

/**
 * What the fake server answers every request with: a status and a JSON body, with the headers that
 * it adds if any, raw bytes of a content type, a body streamed in timed pieces, or nothing at all.
 * A streamed body that ends with 'drop' loses its connection after its last piece, as a stream cut
 * short does.
 */
export type FakeAnswer =
  | {
      readonly status: number;
      readonly body: unknown;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | { readonly status: number; readonly bytes: Uint8Array; readonly contentType: string }
  | {
      readonly status: number;
      readonly pieces: readonly FakePiece[];
      readonly contentType: string;
      readonly end?: 'drop';
    }
  | 'no answer';

/** Answers by route, such as "GET /v1/models", and HTTP 404 to any other route. */
export interface FakeRoutes {
  readonly routes: Readonly<Record<string, FakeAnswer>>;
}

/** What the fake server answers with: the same answer to every request, or answers by route. */
export type FakeServerAnswer = FakeAnswer | FakeRoutes;

const NOT_FOUND: FakeAnswer = { status: 404, body: { error: { message: 'not found' } } };

/** An HTTP server for the adapter tests, in place of nebi-cockpit, a service or an API. */
export interface FakeHttpServer {
  readonly url: string;
  readonly requests: readonly RecordedRequest[];
  /** The headers of each request, in the same order. */
  readonly headers: readonly IncomingHttpHeaders[];
  /** Answers the requests that follow with this answer instead. Setting it cannot fail. */
  changeAnswer(answer: FakeServerAnswer): void;
  /**
   * Holds back the answer to the next request, the answer in force when that request comes, until
   * the release returned is called. Releasing cannot fail. The requests after it are answered at
   * once.
   */
  holdNextAnswer(): () => void;
  /** Stops listening and drops the requests left unanswered, even if it was already stopped. */
  close(): Promise<void>;
}

const runningServers = new Set<FakeHttpServer>();

/** Starts a fake server on a free port of 127.0.0.1, which records each request then answers. */
export async function startFakeHttpServer(firstAnswer: FakeServerAnswer): Promise<FakeHttpServer> {
  let answer = firstAnswer;
  /** What releases the answer to the next request, or null when it goes at once. */
  let nextAnswerRelease: Promise<undefined> | null = null;
  const requests: RecordedRequest[] = [];
  const headers: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => {
    headers.push(request.headers);
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      const route = `${request.method ?? ''} ${request.url ?? ''}`;
      requests.push({ route, body: parseJsonBody(text) });
      const chosen = isFakeRoutes(answer) ? (answer.routes[route] ?? NOT_FOUND) : answer;
      sendAnswerAndForget(response, chosen, nextAnswerRelease);
      nextAnswerRelease = null;
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the fake HTTP server has no port');
  }
  const fake: FakeHttpServer = {
    url: `http://127.0.0.1:${String(address.port)}`,
    requests,
    headers,
    changeAnswer: (next) => {
      answer = next;
    },
    holdNextAnswer: () => {
      const release = Promise.withResolvers<undefined>();
      nextAnswerRelease = release.promise;
      return () => {
        release.resolve(undefined);
      };
    },
    close: () => closeServer(server),
  };
  runningServers.add(fake);
  return fake;
}

function isFakeRoutes(answer: FakeServerAnswer): answer is FakeRoutes {
  return typeof answer === 'object' && 'routes' in answer;
}

/** A request's JSON body, or null when it has none, or another kind, such as a form. */
function parseJsonBody(text: string): unknown {
  if (text === '') {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * Answers in the background, so that a held answer never holds up the requests after it. A failure
 * to answer drops the connection, which the client sees.
 */
function sendAnswerAndForget(
  response: ServerResponse,
  answer: FakeAnswer,
  release: Promise<undefined> | null,
): void {
  sendAnswer(response, answer, release).catch(() => {
    response.destroy();
  });
}

/** Sends the answer, once released when it is held. */
async function sendAnswer(
  response: ServerResponse,
  answer: FakeAnswer,
  release: Promise<undefined> | null,
): Promise<void> {
  if (release !== null) {
    await release;
  }
  if (answer === 'no answer') {
    return;
  }
  if ('bytes' in answer) {
    response.writeHead(answer.status, { 'Content-Type': answer.contentType });
    response.end(answer.bytes);
    return;
  }
  if ('pieces' in answer) {
    response.writeHead(answer.status, { 'Content-Type': answer.contentType });
    for (const piece of answer.pieces) {
      await sleep(piece.afterMs);
      response.write(piece.bytes);
    }
    if (answer.end === 'drop') {
      response.destroy();
      return;
    }
    response.end();
    return;
  }
  response.writeHead(answer.status, { 'Content-Type': 'application/json', ...answer.headers });
  response.end(JSON.stringify(answer.body));
}

/**
 * A 16-bit mono WAV as a voice's server streams it: its header leaves the RIFF and data sizes
 * open, as they are not known yet.
 */
export function makeStreamedWav(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const wav = encodeWav(pcm, sampleRate);
  const header = new DataView(wav.buffer);
  header.setUint32(4, 0xff_ff_ff_ff, true);
  header.setUint32(40, 0xff_ff_ff_ff, true);
  return wav;
}

/** A WAV answered as a steady stream: its header at once, then a sample every pieceMs. */
export function makeSteadyAnswer(wav: Uint8Array, pieceMs: number): FakeAnswer {
  const samples = Array.from({ length: (wav.length - WAV_HEADER_BYTES) / 2 }, (_, index) => ({
    afterMs: pieceMs,
    bytes: wav.subarray(WAV_HEADER_BYTES + index * 2, WAV_HEADER_BYTES + 2 + index * 2),
  }));
  return {
    status: 200,
    contentType: 'audio/wav',
    pieces: [{ afterMs: 0, bytes: wav.subarray(0, WAV_HEADER_BYTES) }, ...samples],
  };
}

/** Stops every fake server the test started, for an afterEach hook. */
export async function closeFakeHttpServers(): Promise<void> {
  const servers = [...runningServers];
  runningServers.clear();
  await Promise.all(servers.map((server) => server.close()));
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
}
