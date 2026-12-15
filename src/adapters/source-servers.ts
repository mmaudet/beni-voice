import type { Source } from '../conversation/sources.ts';
import {
  startMcpToolServer,
  type RunningToolServer,
  type ToolServerStart,
} from './mcp-tool-server.ts';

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

/** The command that starts the source's server, as the presenter would type it. */
export function describeStartCommand(source: Source): string {
  return [source.command, ...source.args].join(' ');
}

/** The command that opens the session of the source's server, as the presenter would type it. */
export function describeLoginCommand(source: Source): string {
  return [source.command, ...source.loginArgs].join(' ');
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
  return startMcpToolServer({
    name: source.serverName,
    command: source.command,
    args: source.args,
    startTimeoutMs: START_TIMEOUT_MS,
    startAttempts: START_ATTEMPTS,
    callTimeoutMs,
  });
}
