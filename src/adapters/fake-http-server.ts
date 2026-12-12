import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';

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
  /** Stops listening and drops the requests left unanswered, even if it was already stopped. */
  close(): Promise<void>;
}

const runningServers = new Set<FakeHttpServer>();

/** Starts a fake server on a free port of 127.0.0.1, which records each request then answers. */
export async function startFakeHttpServer(firstAnswer: FakeAnswer): Promise<FakeHttpServer> {
  let answer = firstAnswer;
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
    close: () => closeServer(server),
  };
  runningServers.add(fake);
  return fake;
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
