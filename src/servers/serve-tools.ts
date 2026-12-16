import {
  type CallToolResult,
  McpServer,
  type StandardSchemaWithJSON,
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { describeError } from '../errors.ts';
import { isRecord } from '../json.ts';

/** What a tool did: text for the model, or an error that the model can read and act on. */
export type ToolOutcome =
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string };

/** A tool of a server. It only reads, as the server tells its client. */
export interface ServedTool {
  readonly name: string;
  readonly description: string;
  /** What the model is told of its arguments, as a JSON schema. The tool checks them itself. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Runs the tool. The signal aborts when the client gives up on the call. */
  readonly run: (
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ) => Promise<ToolOutcome>;
}

export interface ServerInfo {
  readonly name: string;
  readonly version: string;
}

/**
 * Serves read-only tools as an MCP server over stdio, until the client closes its input. The SDK
 * speaks the protocol. What a tool throws is returned to the client as an error that it reads.
 */
export function serveTools(info: ServerInfo, tools: readonly ServedTool[]): void {
  serveStdio(
    () => {
      const server = new McpServer(info);
      for (const tool of tools) {
        server.registerTool(
          tool.name,
          {
            description: tool.description,
            inputSchema: makeSchemaToList(tool.inputSchema),
            annotations: { readOnlyHint: true },
          },
          async (args, context) =>
            makeToolResult(await tool.run(isRecord(args) ? args : {}, context.mcpReq.signal)),
        );
      }
      return server;
    },
    {
      onerror: (error) => {
        process.stderr.write(`The server met an error: ${describeError(error)}\n`);
      },
    },
  );
}

/**
 * A schema that the SDK lists for the model and checks nothing with. A tool checks its own
 * arguments, so that its errors name what the model must fix, and take a null for an argument that
 * the model leaves out. It describes arguments only: the tools declare no output schema, and its
 * output side refuses, as the standard lets it, rather than describe a result as arguments.
 */
function makeSchemaToList(inputSchema: Readonly<Record<string, unknown>>): StandardSchemaWithJSON {
  return {
    '~standard': {
      version: 1,
      vendor: 'beni-voice',
      validate: (value) => ({ value }),
      jsonSchema: {
        input: () => inputSchema,
        output: () => {
          throw new Error('This schema describes the arguments of a tool, not its result.');
        },
      },
    },
  };
}

function makeToolResult(outcome: ToolOutcome): CallToolResult {
  return outcome.ok
    ? { content: [{ type: 'text', text: outcome.text }] }
    : { content: [{ type: 'text', text: outcome.error }], isError: true };
}
