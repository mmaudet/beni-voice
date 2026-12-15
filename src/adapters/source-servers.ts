import { fileURLToPath } from 'node:url';

import type { Source, SourceLaunch } from '../conversation/sources.ts';
import {
  startMcpToolServer,
  type RunningToolServer,
  type ToolServerStart,
} from './mcp-tool-server.ts';

/** Where the scripts of beni-voice's own servers are. */
const SERVERS_FOLDER = new URL('../servers/', import.meta.url);

/** The launcher and the server it starts listed their tools in 2 to 3 s. */
const START_TIMEOUT_MS = 15_000;

/**
 * A server reaches its Twake service as it starts, and exits on any failure: one start of
 * twake-dav in 30 failed when a DNS lookup of its server did, and the next one worked.
 */
const START_ATTEMPTS = 2;

/** The servers of some sources, once each has started or failed to. */
export interface SourceServers {
  /** The servers that started, by source, in the order of the sources. */
  readonly started: ReadonlyMap<Source, RunningToolServer>;
  /** Why each of the other servers did not start, by source. */
  readonly failures: ReadonlyMap<Source, string>;
}

/** A command with its arguments. */
interface Command {
  readonly command: string;
  readonly args: readonly string[];
}

/** What starts a server: Twake's launcher for Twake's, and Node for beni-voice's own scripts. */
function makeStartCommand(launch: SourceLaunch): Command {
  return launch.kind === 'twake'
    ? { command: launch.command, args: launch.args }
    : { command: process.execPath, args: [fileURLToPath(new URL(launch.script, SERVERS_FOLDER))] };
}

/** The command that starts the source's server, as the presenter would type it. */
export function describeStartCommand(source: Source): string {
  const { command, args } = makeStartCommand(source.launch);
  return [command, ...args].join(' ');
}

/**
 * The command that opens the session of the source's server, as the presenter would type it, or
 * null for a server that signs in to nothing.
 */
export function describeLoginCommand(source: Source): string | null {
  const { launch } = source;
  return launch.kind === 'twake' ? [launch.command, ...launch.loginArgs].join(' ') : null;
}

/**
 * Starts the sources' MCP servers at once, each as its source declares. A server that does not
 * start leaves the others running.
 */
export async function startSourceServers(
  sources: readonly Source[],
  callTimeoutMs: number,
): Promise<SourceServers> {
  const starts = await Promise.all(
    sources.map(async (source) => ({
      source,
      start: await startSourceServer(source, callTimeoutMs),
    })),
  );
  const started = new Map<Source, RunningToolServer>();
  const failures = new Map<Source, string>();
  for (const { source, start } of starts) {
    if (start.ok) {
      started.set(source, start.server);
    } else {
      failures.set(source, start.error);
    }
  }
  return { started, failures };
}

function startSourceServer(source: Source, callTimeoutMs: number): Promise<ToolServerStart> {
  const { command, args } = makeStartCommand(source.launch);
  return startMcpToolServer({
    name: source.serverName,
    command,
    args,
    startTimeoutMs: START_TIMEOUT_MS,
    startAttempts: START_ATTEMPTS,
    callTimeoutMs,
  });
}
