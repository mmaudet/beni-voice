import {
  type McpServerSettings,
  type RunningToolServer,
  startMcpToolServer,
  type ToolServerStart,
} from './mcp-tool-server.ts';

/** What a test says of a server to start: how to run it, and what differs from the usual limits. */
export type TestServerSettings = Pick<McpServerSettings, 'name' | 'command' | 'args'> &
  Partial<McpServerSettings>;

/** Limits that a slow machine meets: the server starts once, as a test wants to know if it fails. */
const TEST_LIMITS = { startTimeoutMs: 5_000, startAttempts: 1, callTimeoutMs: 5_000 };

const runningServers: RunningToolServer[] = [];

/** Starts a server for a test, which keeps it up until closeToolServers, if it starts. */
export async function tryToStartToolServer(settings: TestServerSettings): Promise<ToolServerStart> {
  const start = await startMcpToolServer({ ...TEST_LIMITS, ...settings });
  if (start.ok) {
    runningServers.push(start.server);
  }
  return start;
}

/** Starts a server that the test needs running, and fails the test if it does not start. */
export async function startToolServer(settings: TestServerSettings): Promise<RunningToolServer> {
  const start = await tryToStartToolServer(settings);
  if (!start.ok) {
    throw new Error(`the ${settings.name} server did not start: ${start.error}`);
  }
  return start.server;
}

/** Keeps servers that the test started by other means, to close them with the others. */
export function keepToolServers(servers: Iterable<RunningToolServer>): void {
  runningServers.push(...servers);
}

/** Closes the servers that the test started, which each test file does once the test is over. */
export async function closeToolServers(): Promise<void> {
  await Promise.all(runningServers.splice(0).map((server) => server.close()));
}
