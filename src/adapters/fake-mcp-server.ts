import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

import { isRecord } from '../json.ts';

// An MCP server over stdio for the adapter's tests, in place of Twake Calendar's: a script, which
// the tests start, not a module to import. It answers each tool call as the tool's name says, such
// as answers_late, which answers after half a second. Started with --fail-at-start, it says why on
// stderr and exits; with --fail-at-first-start and a file, it does so only when the file does not
// exist, and creates it; with --silent, it never answers.

const TOOLS = [
  {
    name: 'get_todays_schedule',
    description: "Lists today's events.",
    inputSchema: { type: 'object', properties: { calendar: { type: 'string' } } },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: 'create_event',
    description: 'Creates an event.',
    inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'search_events',
    description: 'Finds events.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  },
];

const LATE_ANSWER_MS = 500;

/** An answer to a request, as the server sends it. */
type Answer = { readonly result: unknown } | { readonly error: unknown };

type Reply = Answer | 'no answer' | 'late answer';

function answerTheRequest(method: string, params: Readonly<Record<string, unknown>>): Reply {
  switch (method) {
    case 'initialize':
      return {
        result: {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-dav', version: '1.0.0' },
        },
      };
    case 'tools/list':
      return { result: { tools: TOOLS } };
    case 'tools/call':
      return callTheTool(params.name, params.arguments);
    default:
      return { error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

function callTheTool(name: unknown, args: unknown): Reply {
  switch (name) {
    case 'get_todays_schedule':
      return {
        result: { content: [{ type: 'text', text: `No events. ${JSON.stringify(args)}` }] },
      };
    case 'reports_an_error':
      return {
        result: {
          content: [{ type: 'text', text: "Could not understand the date range: 'demain'." }],
          isError: true,
        },
      };
    case 'reads_the_environment':
      return { result: { content: [{ type: 'text', text: readVariable(args) }] } };
    case 'reads_the_arguments':
      return { result: { content: [{ type: 'text', text: process.argv.slice(1).join(' ') }] } };
    case 'never_answers':
      return 'no answer';
    case 'answers_late':
      return 'late answer';
    case 'exits':
      return process.exit(1);
    default:
      return { error: { code: -32602, message: `Unknown tool: ${String(name)}` } };
  }
}

/** The value of the environment variable that a call names in its arguments, or "unset". */
function readVariable(args: unknown): string {
  const name = isRecord(args) ? args.name : null;
  return typeof name === 'string' ? (process.env[name] ?? 'unset') : 'unset';
}

function send(id: unknown, answer: Answer): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...answer })}\n`);
}

if (process.argv.includes('--fail-at-start')) {
  for (let module = 1; module <= 40; module += 1) {
    process.stderr.write(`Loading module ${String(module)}…\n`);
  }
  process.stderr.write('Not logged in. Run: mcp-twake-ai login\n');
  process.exit(1);
}
const firstStartFlag = process.argv.indexOf('--fail-at-first-start');
const firstStartFile = firstStartFlag === -1 ? null : (process.argv[firstStartFlag + 1] ?? null);
if (firstStartFile !== null && !existsSync(firstStartFile)) {
  writeFileSync(firstStartFile, '');
  process.stderr.write('The DAV server could not be reached (ENOTFOUND)\n');
  process.exit(1);
}
process.stderr.write('fake-dav is listening on stdio\n');
const silent = process.argv.includes('--silent');
const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const message: unknown = JSON.parse(line);
  // Notifications have no id, and get no answer.
  if (silent || !isRecord(message) || !('id' in message) || typeof message.method !== 'string') {
    return;
  }
  const { id } = message;
  const reply = answerTheRequest(message.method, isRecord(message.params) ? message.params : {});
  if (reply === 'late answer') {
    setTimeout(() => {
      send(id, { result: { content: [{ type: 'text', text: 'Answered late.' }] } });
    }, LATE_ANSWER_MS);
  } else if (reply !== 'no answer') {
    send(id, reply);
  }
});
lines.on('close', () => {
  process.exit(0);
});
