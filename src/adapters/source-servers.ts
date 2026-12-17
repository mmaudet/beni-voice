import { fileURLToPath } from 'node:url';

import type { SessionLanguage } from '../conversation/language.ts';
import type { Source, SourceLaunch } from '../conversation/sources.ts';
import { API_KEY_ENV, LANGUAGE_ENV, TOOL_TIMEOUT_ENV } from '../server-env.ts';
import { type KeychainItem, type KeychainSecret, makeKeychainItem } from './keychain.ts';
import { startMcpToolServer, type RunningToolServer } from './mcp-tool-server.ts';

/** Where the scripts of beni-voice's own servers are. */
const SERVERS_FOLDER = new URL('../servers/', import.meta.url);

/** The launcher and the server it starts listed their tools in 2 to 3 s. */
const START_TIMEOUT_MS = 15_000;

/**
 * A server reaches its Twake service as it starts, and exits on any failure: one start of
 * twake-dav in 30 failed when a DNS lookup of its server did, and the next one worked.
 */
const START_ATTEMPTS = 2;

/** Why the server of a source did not start. */
export type SourceFailure =
  | {
      /** The key that the server needs could not be read, so its server was not started. */
      readonly kind: 'key';
      readonly item: KeychainItem;
      readonly reason: string;
    }
  | { readonly kind: 'start'; readonly reason: string };

/** The servers of some sources, once each has started or failed to. */
export interface SourceServers {
  /** The servers that started, by source, in the order of the sources. */
  readonly started: ReadonlyMap<Source, RunningToolServer>;
  /** Why each of the other servers did not start, by source. */
  readonly failures: ReadonlyMap<Source, SourceFailure>;
}

export interface SourceServerSettings {
  /** How long a call of a tool may take, unless the source of the tool has a limit of its own. */
  readonly callTimeoutMs: number;
  /** The language of the session, which the servers of beni-voice's own are told. */
  readonly language: SessionLanguage;
  /** Reads the key that the server of a source needs, from where it is kept. */
  readonly fetchKey: (item: KeychainItem) => Promise<KeychainSecret>;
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
 * Starts the sources' MCP servers at once, each as its source declares, with the key that its
 * source needs. A server that does not start leaves the others running.
 */
export async function startSourceServers(
  sources: readonly Source[],
  settings: SourceServerSettings,
): Promise<SourceServers> {
  const starts = await Promise.all(
    sources.map(async (source) => ({ source, start: await startSourceServer(source, settings) })),
  );
  const started = new Map<Source, RunningToolServer>();
  const failures = new Map<Source, SourceFailure>();
  for (const { source, start } of starts) {
    if (start.ok) {
      started.set(source, start.server);
    } else {
      failures.set(source, start.failure);
    }
  }
  return { started, failures };
}

type SourceStart =
  | { readonly ok: true; readonly server: RunningToolServer }
  | { readonly ok: false; readonly failure: SourceFailure };

async function startSourceServer(
  source: Source,
  settings: SourceServerSettings,
): Promise<SourceStart> {
  const { launch } = source;
  // The limit that holds the wait for a call, and tells an own server when to answer by.
  const callTimeoutMs = source.callTimeoutMs ?? settings.callTimeoutMs;
  // What an own server needs reaches it through its environment only: the arguments of a process
  // can be listed.
  let env: Readonly<Record<string, string>> = {};
  if (launch.kind === 'own') {
    env = { [TOOL_TIMEOUT_ENV]: String(callTimeoutMs), [LANGUAGE_ENV]: settings.language };
    // A source whose service takes no key reads nothing from the Keychain.
    if (launch.keyAccount !== undefined) {
      const item = makeKeychainItem(launch.keyAccount);
      const key = await settings.fetchKey(item);
      if (!key.ok) {
        return { ok: false, failure: { kind: 'key', item, reason: key.error } };
      }
      env = { ...env, [API_KEY_ENV]: key.secret };
    }
  }
  const { command, args } = makeStartCommand(launch);
  const start = await startMcpToolServer({
    name: source.serverName,
    command,
    args,
    env,
    startTimeoutMs: START_TIMEOUT_MS,
    startAttempts: START_ATTEMPTS,
    callTimeoutMs,
  });
  return start.ok ? start : { ok: false, failure: { kind: 'start', reason: start.error } };
}
