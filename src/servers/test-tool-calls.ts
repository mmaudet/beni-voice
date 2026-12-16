import type { Stream } from 'node:stream';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import type { FakeAnswer, FakeHttpServer } from '../adapters/fake-http-server.ts';
import type { ToolResult } from '../conversation/ports.ts';

// What the tests of a server of beni-voice's own share, to call its tools against a fake service
// and read what it asked and said.

/** What the tool returned to the model, which is JSON when it did what it was asked. */
export function readReport(result: ToolResult): unknown {
  if (!result.ok) {
    throw new Error(`the call failed: ${result.error}`);
  }
  const report: unknown = JSON.parse(result.content);
  return report;
}

/** The route and the query of the only request that the fake server received. */
export function readRequest(fake: FakeHttpServer): {
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
} {
  const [request, ...others] = fake.requests;
  if (request === undefined || others.length > 0) {
    throw new Error(`expected one request, got ${String(fake.requests.length)}`);
  }
  const url = new URL(request.route.replace(/^GET /, ''), 'http://localhost');
  return { path: url.pathname, query: Object.fromEntries(url.searchParams) };
}

/** What a stream says until it ends. */
function collectText(stream: Stream | null): Promise<string> {
  return new Promise((resolve) => {
    if (stream === null) {
      resolve('');
      return;
    }
    let text = '';
    stream.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
    });
    stream.on('end', () => {
      resolve(text);
    });
  });
}

/** A call to make to a server that is started for it. */
export interface HeardCall {
  /** The path of the server's script. */
  readonly script: string;
  readonly env: Readonly<Record<string, string>>;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/**
 * Starts the server, makes the call, and returns all that the server said: its answer on stdout and
 * what it wrote on stderr. It uses a client of its own, as beni-voice's keeps the server's stderr
 * only while the server starts.
 */
export async function callToolAndHearAll({ script, env, tool, args }: HeardCall): Promise<string> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [script],
    env,
    stderr: 'pipe',
  });
  const stderr = collectText(transport.stderr);
  const client = new Client({ name: 'server-test', version: '0.1.0' }, { capabilities: {} });
  let answer: unknown;
  try {
    await client.connect(transport, { timeout: 5_000 });
    answer = await client.callTool({ name: tool, arguments: { ...args } }, { timeout: 5_000 });
  } finally {
    await client.close();
  }
  return `${JSON.stringify(answer)}\n${await stderr}`;
}

/** A JSON answer that comes after this long, as a slow service gives it. */
export function makeSlowAnswer(body: unknown, afterMs: number): FakeAnswer {
  return {
    status: 200,
    pieces: [{ afterMs, bytes: new TextEncoder().encode(JSON.stringify(body)) }],
    contentType: 'application/json',
  };
}
