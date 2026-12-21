import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';

// What the end-to-end tests of the robot share to see what beni-voice asks of nebi-cockpit: a proxy
// that sits between them, for the HTTP requests and for the upgrade of the intercom's WebSocket,
// which it passes on as a tunnel of bytes. What the robot got is read from nebi-cockpit itself.

export interface RecordedRequest {
  /** The method and path, such as "POST /api/eyes/release". */
  readonly route: string;
  /** The JSON body; null when there is none, and the text of a body that is no JSON. */
  readonly body: unknown;
  /** When the proxy had the request, in milliseconds of the monotonic clock of performance.now(). */
  readonly receivedAt: number;
  /** When the proxy passed the answer back, on the same clock; null while the request waits. */
  answeredAt: number | null;
}

export interface RecordingProxy {
  readonly url: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

/** What the proxy's handlers share: where they pass requests on, and what they keep. */
interface ProxyState {
  /** Where the requests go; null for a proxy that refuses them all. */
  readonly target: string | null;
  readonly requests: RecordedRequest[];
  /** The sockets of the tunnels, which the server no longer tracks once they are upgraded. */
  readonly tunnels: Set<Duplex>;
}

/**
 * Records each request, then forwards it to the target and passes its answer back; null answers
 * 503. A WebSocket upgrade is recorded as the request that it is, and passed on as a tunnel of
 * bytes, as the robot's body derives the address of the intercom from the one of the cockpit.
 */
export async function startRecordingProxy(target: string | null): Promise<RecordingProxy> {
  const proxy: ProxyState = { target, requests: [], tunnels: new Set() };
  const server = createServer((request, response) => {
    forward(proxy, request, response).catch((error: unknown) => {
      response.writeHead(502).end(String(error));
    });
  });
  server.on('upgrade', (request, client, head) => {
    tunnelUpgrade(proxy, request, client, head);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the recording proxy has no port');
  }
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    requests: proxy.requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
        for (const socket of proxy.tunnels) {
          socket.destroy();
        }
      }),
  };
}

/** Records the request the moment the proxy has it, and gives its record. */
function recordRequest(
  request: IncomingMessage,
  body: unknown,
  requests: RecordedRequest[],
): RecordedRequest {
  const recorded: RecordedRequest = {
    route: `${request.method ?? '?'} ${request.url ?? '?'}`,
    body,
    receivedAt: performance.now(),
    answeredAt: null,
  };
  requests.push(recorded);
  return recorded;
}

/**
 * Records the request the moment the proxy has it. A proxy with no target answers it as refused,
 * with the 503 that `refuse` writes, and gives nothing back; any other gives the record, and the
 * target to pass the request on to.
 */
function recordOrRefuse(
  { target, requests }: ProxyState,
  request: IncomingMessage,
  body: unknown,
  refuse: () => void,
): { readonly recorded: RecordedRequest; readonly target: string } | null {
  const recorded = recordRequest(request, body, requests);
  if (target === null) {
    recorded.answeredAt = performance.now();
    refuse();
    return null;
  }
  return { recorded, target };
}

/** The JSON that a body holds; null for none, and its text for what is no JSON. */
function parseBody(text: string): unknown {
  if (text === '') {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

async function forward(
  proxy: ProxyState,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) {
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  const accepted = recordOrRefuse(proxy, request, parseBody(body), () => {
    response.writeHead(503).end();
  });
  if (accepted === null) {
    return;
  }
  const { recorded, target } = accepted;
  const headers: Record<string, string> = {};
  if (request.headers['content-type'] !== undefined) {
    headers['Content-Type'] = request.headers['content-type'];
  }
  const answer = await fetch(new URL(request.url ?? '/', target), {
    method: request.method ?? 'GET',
    headers,
    ...(body === '' ? {} : { body }),
  });
  const answerBody = Buffer.from(await answer.arrayBuffer());
  recorded.answeredAt = performance.now();
  response.writeHead(answer.status, {
    'Content-Type': answer.headers.get('content-type') ?? 'application/octet-stream',
  });
  response.end(answerBody);
}

/**
 * Passes the upgrade to the target as a tunnel of bytes: its request line and raw headers go
 * first, then the bytes that came with them, and then each side's bytes go to the other. Either
 * side's error or close destroys both. A proxy without a target refuses the upgrade, as it does
 * any request.
 */
function tunnelUpgrade(
  proxy: ProxyState,
  request: IncomingMessage,
  client: Duplex,
  head: Buffer,
): void {
  const accepted = recordOrRefuse(proxy, request, null, () => {
    client.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
  });
  if (accepted === null) {
    return;
  }
  const { recorded, target } = accepted;
  const { hostname, port } = new URL(target);
  const cockpitSocket = connect(Number(port), hostname);
  proxy.tunnels.add(client).add(cockpitSocket);
  const destroyBoth = (): void => {
    client.destroy();
    cockpitSocket.destroy();
    proxy.tunnels.delete(client);
    proxy.tunnels.delete(cockpitSocket);
  };
  for (const side of [client, cockpitSocket]) {
    side.on('error', destroyBoth);
    side.on('close', destroyBoth);
  }
  cockpitSocket.once('connect', () => {
    cockpitSocket.write(describeUpgrade(request));
    cockpitSocket.write(head);
    client.pipe(cockpitSocket);
    cockpitSocket.pipe(client);
    cockpitSocket.once('data', () => {
      recorded.answeredAt = performance.now();
    });
  });
}

/** The request line and the raw headers of the upgrade, as the client sent them. */
function describeUpgrade(request: IncomingMessage): string {
  const lines = [`${request.method ?? 'GET'} ${request.url ?? '/'} HTTP/${request.httpVersion}`];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    lines.push(`${request.rawHeaders[index] ?? ''}: ${request.rawHeaders[index + 1] ?? ''}`);
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
}
