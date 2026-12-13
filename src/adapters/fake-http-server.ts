import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';

/** A request the fake server received. */
export interface RecordedRequest {
  /** The method and path, such as "POST /api/safety". */
  readonly route: string;
  /** The JSON body, or null when the request has none. */
  readonly body: unknown;
}

/**
 * What the fake server answers every request with: a status and a JSON body, raw bytes of a
 * content type, or nothing at all.
 */
export type FakeAnswer =
  | { readonly status: number; readonly body: unknown }
  | { readonly status: number; readonly bytes: Uint8Array; readonly contentType: string }
  | 'no answer';

/** An HTTP server for the adapter tests, in place of a daemon, a service or an API. */
export interface FakeHttpServer {
  readonly url: string;
  readonly requests: readonly RecordedRequest[];
  /** The headers of each request, in the same order. */
  readonly headers: readonly IncomingHttpHeaders[];
  /** Answers the requests that follow with this answer instead. Setting it cannot fail. */
  changeAnswer(answer: FakeAnswer): void;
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
export async function startFakeHttpServer(firstAnswer: FakeAnswer): Promise<FakeHttpServer> {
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
      requests.push({
        route: `${request.method ?? ''} ${request.url ?? ''}`,
        body: text === '' ? null : (JSON.parse(text) as unknown),
      });
      sendAnswerAndForget(response, answer, nextAnswerRelease);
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
  response.writeHead(answer.status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(answer.body));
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
