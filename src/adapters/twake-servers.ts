import {
  startMcpToolServer,
  type RunningToolServer,
  type ToolServerStart,
} from './mcp-tool-server.ts';

const COMMAND = 'mcp-twake-ai';

/** The agent for which the launcher keeps beni-voice's own sessions with Twake. */
const AGENT = 'beni-voice';

/** The launcher and the server it starts listed their tools in 2 to 3 s. */
const START_TIMEOUT_MS = 15_000;

/**
 * A server reaches its Twake service as it starts, and exits on any failure: one start of
 * twake-dav in 30 failed when a DNS lookup of its server did, and the next one worked.
 */
const START_ATTEMPTS = 2;

/** A Twake service that beni-voice reads through the MCP server the launcher starts for it. */
export interface TwakeService {
  /** Its name for the presenter, such as Twake Calendar. */
  readonly displayName: string;
  /** Its name for the launcher, such as dav. */
  readonly launcherName: string;
  /** The name of its server, which prefixes the names of its tools for the model. */
  readonly serverName: string;
  /** What the launcher's login command takes to open the session that its server uses. */
  readonly loginArgs: readonly string[];
}

/** The servers of some Twake services, once each has started or failed to. */
export interface TwakeServers {
  /** The servers that started, by service, in the order of the services. */
  readonly started: ReadonlyMap<TwakeService, RunningToolServer>;
  /** Why each of the other servers did not start, by service. */
  readonly failures: ReadonlyMap<TwakeService, string>;
}

export const TWAKE_CALENDAR: TwakeService = {
  displayName: 'Twake Calendar',
  launcherName: 'dav',
  serverName: 'twake-dav',
  loginArgs: [],
};

export const TWAKE_MAIL: TwakeService = {
  displayName: 'Twake Mail',
  launcherName: 'mail',
  serverName: 'twake-mail',
  loginArgs: [],
};

export const TWAKE_CHAT: TwakeService = {
  displayName: 'Twake Chat',
  launcherName: 'chat',
  serverName: 'twake-chat',
  loginArgs: ['--chat', '--agent', AGENT],
};

/** The services whose servers start with beni-voice. */
export const TWAKE_SERVICES: readonly TwakeService[] = [TWAKE_CALENDAR, TWAKE_MAIL, TWAKE_CHAT];

/** The command that starts the service's server, as the presenter would type it. */
export function describeTwakeCommand(service: TwakeService): string {
  return [COMMAND, ...computeArgs(service)].join(' ');
}

/** The command that opens the session of the service's server, as the presenter would type it. */
export function describeTwakeLogin(service: TwakeService): string {
  return [COMMAND, 'login', ...service.loginArgs].join(' ');
}

/**
 * Starts the services' MCP servers at once with the mcp-twake-ai launcher, which signs in to Twake
 * with its own sessions. A server that does not start leaves the others running.
 */
export async function startTwakeServers(
  services: readonly TwakeService[],
  callTimeoutMs: number,
): Promise<TwakeServers> {
  const starts = await Promise.all(
    services.map(async (service) => ({
      service,
      start: await startTwakeServer(service, callTimeoutMs),
    })),
  );
  const started = new Map<TwakeService, RunningToolServer>();
  const failures = new Map<TwakeService, string>();
  for (const { service, start } of starts) {
    if (start.ok) {
      started.set(service, start.server);
    } else {
      failures.set(service, start.error);
    }
  }
  return { started, failures };
}

function startTwakeServer(service: TwakeService, callTimeoutMs: number): Promise<ToolServerStart> {
  return startMcpToolServer({
    name: service.serverName,
    command: COMMAND,
    args: computeArgs(service),
    startTimeoutMs: START_TIMEOUT_MS,
    startAttempts: START_ATTEMPTS,
    callTimeoutMs,
  });
}

function computeArgs(service: TwakeService): string[] {
  return ['run', service.launcherName, '--agent', AGENT];
}
