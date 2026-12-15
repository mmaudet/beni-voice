import { describe, expect, it } from 'vitest';

import type { RunningToolServer } from './adapters/mcp-tool-server.ts';
import type { SourceServers } from './adapters/source-servers.ts';
import type { ToolDescription } from './conversation/ports.ts';
import { type Source, SOURCES } from './conversation/sources.ts';
import { describeStartupChecks, findSourceWarnings } from './startup.ts';

describe('what the startup says that it checks', () => {
  it('names the services of every active source, then the microphone', () => {
    const line = describeStartupChecks(['Twake Calendar', 'Twake Mail', 'Twake Chat'], 'mac');

    expect(line).toBe(
      'Checking ffmpeg, the voices, the transcription service, the language model, ' +
        'Twake Calendar, Twake Mail, Twake Chat and the microphone…',
    );
  });

  it('does not name the service of a source that is off', () => {
    const line = describeStartupChecks(['Twake Calendar', 'Twake Chat'], 'mac');

    expect(line).toBe(
      'Checking ffmpeg, the voices, the transcription service, the language model, ' +
        'Twake Calendar, Twake Chat and the microphone…',
    );
  });

  it('names no service when no source is active', () => {
    const line = describeStartupChecks([], 'mac');

    expect(line).toBe(
      'Checking ffmpeg, the voices, the transcription service, the language model and the ' +
        'microphone…',
    );
  });

  it("names the robot's daemon, before the microphone, for the robot", () => {
    const line = describeStartupChecks(['Twake Calendar'], 'robot');

    expect(line).toBe(
      'Checking ffmpeg, the voices, the transcription service, the language model, ' +
        "Twake Calendar, the robot's daemon and the microphone…",
    );
  });
});

/** What is wrong with a server that started: allowed tools that it lacks or may write with. */
interface ServerFaults {
  /** Allowed tools that it does not list. */
  readonly missing?: readonly string[];
  /** Allowed tools that it lists without saying that they only read. */
  readonly mayWrite?: readonly string[];
}

/** The server of a source that started, listing the tools the source allows but for its faults. */
function makeServer(source: Source, faults: ServerFaults = {}): RunningToolServer {
  return {
    name: source.serverName,
    tools: source.tools
      .filter((name) => faults.missing?.includes(name) !== true)
      .map((name): ToolDescription => ({
        name,
        description: `The ${name} tool.`,
        inputSchema: { type: 'object', properties: {} },
        readOnly: faults.mayWrite?.includes(name) !== true,
      })),
    callTool: () => Promise.resolve({ ok: true, content: 'Nothing.' }),
    close: () => Promise.resolve(),
  };
}

/** What the servers of some sources came to: those that started, and why the others did not. */
interface Outcomes {
  readonly started?: readonly (readonly [Source, RunningToolServer])[];
  readonly failures?: readonly (readonly [Source, string])[];
}

function makeSourceServers({ started = [], failures = [] }: Outcomes): SourceServers {
  return { started: new Map(started), failures: new Map(failures) };
}

describe('what the startup warns of in the sources', () => {
  it('names an allowed tool that the server of a source does not list, and logs the same', () => {
    const servers = makeSourceServers({
      started: [[SOURCES.chat, makeServer(SOURCES.chat, { missing: ['get_mentions'] })]],
    });

    expect(findSourceWarnings(servers)).toEqual([
      {
        line: "Twake Chat's server does not list get_mentions, so Beni will not use it.",
        event: 'tool_unavailable',
        fields: { server: 'twake-chat', tool: 'get_mentions', reason: 'missing' },
      },
    ]);
  });

  it('names an allowed tool that its server lists without saying that it only reads', () => {
    const servers = makeSourceServers({
      started: [[SOURCES.mail, makeServer(SOURCES.mail, { mayWrite: ['get_email'] })]],
    });

    expect(findSourceWarnings(servers)).toEqual([
      {
        line:
          "Twake Mail's server lists get_email without saying that it only reads, " +
          'so Beni will not use it.',
        event: 'tool_unavailable',
        fields: { server: 'twake-mail', tool: 'get_email', reason: 'may write' },
      },
    ]);
  });

  it('has nothing to say when each server lists its allowed tools as only reading', () => {
    const servers = makeSourceServers({
      started: [
        [SOURCES.calendar, makeServer(SOURCES.calendar)],
        [SOURCES.mail, makeServer(SOURCES.mail)],
        [SOURCES.chat, makeServer(SOURCES.chat)],
      ],
    });

    expect(findSourceWarnings(servers)).toEqual([]);
  });

  it('covers every source that started, one after the other', () => {
    const servers = makeSourceServers({
      started: [
        [SOURCES.calendar, makeServer(SOURCES.calendar, { missing: ['search_events'] })],
        [SOURCES.mail, makeServer(SOURCES.mail)],
        [SOURCES.chat, makeServer(SOURCES.chat, { mayWrite: ['get_unread'] })],
      ],
    });

    expect(findSourceWarnings(servers).map(({ line }) => line)).toEqual([
      "Twake Calendar's server does not list search_events, so Beni will not use it.",
      "Twake Chat's server lists get_unread without saying that it only reads, " +
        'so Beni will not use it.',
    ]);
  });
});
