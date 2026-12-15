import { Client, SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import type { ToolDescription, ToolResult, ToolServer } from '../conversation/ports.ts';
import { describeError, describeTimeout, isNotFoundError } from '../errors.ts';

/** How to start an MCP server that speaks over stdio, and how long to wait for it. */
export interface McpServerSettings {
  /** Its name, which prefixes the names of its tools for the model, such as twake-dav. */
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  /**
   * What the server's process gets of the environment, on top of the SDK's defaults, such as its
   * PATH. A secret goes here, not in the arguments, which any process can list.
   */
  readonly env?: Readonly<Record<string, string>>;
  /** How long it may take to start and list its tools. */
  readonly startTimeoutMs: number;
  /** How many times to try starting it: one that reaches the network as it starts may fail once. */
  readonly startAttempts: number;
  /** How long a call of one of its tools may take, unless the call asks for another time. */
  readonly callTimeoutMs: number;
}

/** A tool server that runs until it is closed. */
export interface RunningToolServer extends ToolServer {
  /**
   * Stops the server, with a signal if closing its input is not enough. A started server always
   * stops, so there is nothing to return.
   */
  close(): Promise<void>;
}

export type ToolServerStart =
  | { readonly ok: true; readonly server: RunningToolServer }
  | { readonly ok: false; readonly error: string };

const CLIENT_INFO = { name: 'beni-voice', version: '0.1.0' };

/** The end of what the server said on stderr, kept to explain a failed start. */
const STDERR_TAIL_LENGTH = 500;

/**
 * Starts an MCP server over stdio, and lists its tools, trying again as many times as the settings
 * allow. beni-voice declares no client capability: a server that would ask the presenter to approve
 * a write cannot ask, and so refuses it.
 */
export async function startMcpToolServer(settings: McpServerSettings): Promise<ToolServerStart> {
  let start = await startOnce(settings);
  for (let attempt = 2; !start.ok && attempt <= settings.startAttempts; attempt += 1) {
    start = await startOnce(settings);
  }
  return start;
}

async function startOnce(settings: McpServerSettings): Promise<ToolServerStart> {
  const { command, args, env, startTimeoutMs, callTimeoutMs } = settings;
  const transport = new StdioClientTransport({
    command,
    args: [...args],
    env: { ...env },
    stderr: 'pipe',
  });
  // The server's logs may tell what its tools read: they are kept only while it starts.
  let starting = true;
  const startLog = makeTextTail(STDERR_TAIL_LENGTH);
  transport.stderr?.on('data', (chunk: Buffer) => {
    if (starting) {
      startLog.add(chunk.toString('utf8'));
    }
  });
  const client = new Client(CLIENT_INFO, { capabilities: {} });
  try {
    await client.connect(transport, { timeout: startTimeoutMs });
    const { tools } = await client.listTools(undefined, { timeout: startTimeoutMs });
    starting = false;
    startLog.clear();
    return {
      ok: true,
      server: {
        name: settings.name,
        tools: tools.map((tool): ToolDescription => ({
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema,
          // A tool that does not say it only reads may write.
          readOnly: tool.annotations?.readOnlyHint === true,
        })),
        callTool: async (name, toolArgs, options = {}): Promise<ToolResult> => {
          const timeoutMs = options.timeoutMs ?? callTimeoutMs;
          try {
            const result = await client.callTool(
              { name, arguments: { ...toolArgs } },
              { timeout: timeoutMs },
            );
            const text = result.content
              .flatMap((block) => (block.type === 'text' ? [block.text] : []))
              .join('\n');
            // A tool reports what the model can fix, such as a date it could not read, as a result.
            return { ok: true, content: result.isError === true ? `Error: ${text}` : text };
          } catch (error: unknown) {
            return { ok: false, error: describeFailure(error, timeoutMs) };
          }
        },
        close: () => client.close(),
      },
    };
  } catch (error: unknown) {
    await client.close();
    if (isNotFoundError(error)) {
      return { ok: false, error: `${command} is not installed` };
    }
    const said = startLog.read();
    const failure = describeFailure(error, startTimeoutMs);
    return { ok: false, error: said === '' ? failure : `${failure}. It said: ${said}` };
  }
}

interface TextTail {
  add(text: string): void;
  /** The last whole lines, trimmed. */
  read(): string;
  clear(): void;
}

/** Keeps the end of a stream of text, at most this many characters. */
function makeTextTail(maxLength: number): TextTail {
  let tail = '';
  let isCut = false;
  return {
    add: (text) => {
      const all = tail + text;
      isCut ||= all.length > maxLength;
      tail = all.slice(-maxLength);
    },
    // A cut tail starts in the middle of a line, which is dropped.
    read: () => (isCut ? tail.slice(tail.indexOf('\n') + 1) : tail).trim(),
    clear: () => {
      tail = '';
      isCut = false;
    },
  };
}

function describeFailure(error: unknown, timeoutMs: number): string {
  return error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout
    ? `it ${describeTimeout(timeoutMs)}`
    : describeError(error);
}
