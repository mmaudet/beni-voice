import { startMcpToolServer, type ToolServerStart } from './mcp-tool-server.ts';

const COMMAND = 'mcp-twake-ai';
const ARGS = ['run', 'dav', '--agent', 'beni-voice'];

/** The launcher and the server it starts listed their tools in about 2 s. */
const START_TIMEOUT_MS = 15_000;

/**
 * twake-dav reaches its DAV server as it starts, and exits on any failure: one start in 30 failed
 * when a DNS lookup of the server did, and the next one worked.
 */
const START_ATTEMPTS = 2;

/** The command that starts Twake Calendar's MCP server, as the presenter would type it. */
export const TWAKE_CALENDAR_COMMAND = [COMMAND, ...ARGS].join(' ');

/**
 * Starts Twake Calendar's MCP server, twake-dav, with the mcp-twake-ai launcher, which signs in to
 * Twake with its own session.
 */
export function startTwakeCalendar(callTimeoutMs: number): Promise<ToolServerStart> {
  return startMcpToolServer({
    name: 'twake-dav',
    command: COMMAND,
    args: ARGS,
    startTimeoutMs: START_TIMEOUT_MS,
    startAttempts: START_ATTEMPTS,
    callTimeoutMs,
  });
}
