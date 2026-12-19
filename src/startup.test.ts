import { describe, expect, it } from 'vitest';

import type { RunningToolServer } from './adapters/mcp-tool-server.ts';
import type { SourceFailure, SourceServers } from './adapters/source-servers.ts';
import type { AudioFrame } from './audio/frames.ts';
import type { OutputSettings } from './config.ts';
import type {
  BodyCommandResult,
  OutputTarget,
  Recorder,
  RobotBody,
  ToolDescription,
  ToolResult,
} from './conversation/ports.ts';
import { type Source, SOURCES } from './conversation/sources.ts';
import {
  describeStartupChecks,
  fetchInboxLookup,
  findAudioTools,
  findMicrophoneProblem,
  findSourceWarnings,
  pauseTheRobotsOwnWakeUp,
} from './startup.ts';

/** A robot body that does as told, and answers the pause of its own wake-up with paused. */
function makeBodyThatPauses(paused: BodyCommandResult, calls: string[]): RobotBody {
  const ok = (): Promise<BodyCommandResult> => Promise.resolve({ ok: true });
  return {
    lightLeds: ok,
    releaseLeds: ok,
    turnLedsOff: ok,
    say: () => Promise.resolve({ ok: true, completed: true }),
    cancelSpeech: ok,
    prepare: ok,
    pauseOwnWakeUp: () => {
      calls.push('pauseOwnWakeUp');
      return Promise.resolve(paused);
    },
    resumeOwnWakeUp: ok,
  };
}

describe("the robot's own voice wake-up at startup", () => {
  it('pauses it through the robot, and warns of nothing once it is paused', async () => {
    const calls: string[] = [];
    const output: OutputTarget = { kind: 'robot', body: makeBodyThatPauses({ ok: true }, calls) };

    const warnings = await pauseTheRobotsOwnWakeUp(output);

    expect(calls).toEqual(['pauseOwnWakeUp']);
    expect(warnings).toEqual([]);
  });

  it('warns, on a line and in the logs, when nebi-cockpit refuses to pause it, and the startup goes on', async () => {
    const calls: string[] = [];
    const output: OutputTarget = {
      kind: 'robot',
      body: makeBodyThatPauses({ ok: false, error: 'robot not connected' }, calls),
    };

    const warnings = await pauseTheRobotsOwnWakeUp(output);

    expect(warnings).toEqual([
      {
        line:
          "The robot's own voice wake-up could not be paused (robot not connected): the robot's " +
          'eyes may flicker while someone speaks to it.',
        event: 'robot_wake_up_not_paused',
        fields: { message: 'robot not connected' },
      },
    ]);
  });

  it("leaves the Mac's output alone", async () => {
    const output: OutputTarget = {
      kind: 'mac',
      speaker: {
        start: () => {
          throw new Error('no speaker in this test');
        },
      },
    };

    expect(await pauseTheRobotsOwnWakeUp(output)).toEqual([]);
  });
});

describe('what the startup says that it checks', () => {
  it('names the services of every active source, then the microphone', () => {
    const line = describeStartupChecks(['Twake Calendar', 'Twake Mail', 'Twake Chat'], MAC);

    expect(line).toBe(
      'Checking ffmpeg, the voices, the transcription service, the language model, ' +
        'Twake Calendar, Twake Mail, Twake Chat and the microphone…',
    );
  });

  it('does not name the service of a source that is off', () => {
    const line = describeStartupChecks(['Twake Calendar', 'Twake Chat'], MAC);

    expect(line).toBe(
      'Checking ffmpeg, the voices, the transcription service, the language model, ' +
        'Twake Calendar, Twake Chat and the microphone…',
    );
  });

  it('names no service when no source is active', () => {
    const line = describeStartupChecks([], MAC);

    expect(line).toBe(
      'Checking ffmpeg, the voices, the transcription service, the language model and the ' +
        'microphone…',
    );
  });

  it("names nebi-cockpit, before the microphone, for the robot with the Mac's microphone", () => {
    const line = describeStartupChecks(['Twake Calendar'], ROBOT_WITH_THE_MACS_MICROPHONE);

    expect(line).toBe(
      'Checking ffmpeg, the voices, the transcription service, the language model, ' +
        'Twake Calendar, nebi-cockpit and the microphone…',
    );
  });

  it('names no ffmpeg when Beni listens through the robot, which checks none', () => {
    const line = describeStartupChecks(['Twake Calendar'], ROBOT_WITH_ITS_MICROPHONE);

    expect(line).toBe(
      'Checking the voices, the transcription service, the language model, ' +
        'Twake Calendar, nebi-cockpit and the microphone…',
    );
  });
});

/** The Mac's output, which needs no robot, and so listens through the Mac's microphone. */
const MAC: OutputSettings = { kind: 'mac' };

/** The robot's output, with the Mac's microphone that the presenter chose with input mac. */
const ROBOT_WITH_THE_MACS_MICROPHONE: OutputSettings = {
  kind: 'robot',
  cockpitUrl: 'http://127.0.0.1:8000/',
  input: 'mac',
};

/** The robot's output, with its own microphone, which is its default. */
const ROBOT_WITH_ITS_MICROPHONE: OutputSettings = {
  kind: 'robot',
  cockpitUrl: 'http://127.0.0.1:8000/',
  input: 'robot',
};

describe('the audio tools that the startup requires', () => {
  it.each([
    { what: "the Mac's output and microphone", output: MAC, tools: ['ffmpeg', 'ffplay'] },
    {
      what: "the robot's output and the Mac's microphone",
      output: ROBOT_WITH_THE_MACS_MICROPHONE,
      tools: ['ffmpeg'],
    },
    { what: "the robot's output and microphone", output: ROBOT_WITH_ITS_MICROPHONE, tools: [] },
  ])('are $tools for $what', ({ output, tools }) => {
    expect(findAudioTools(output).tools).toEqual(tools);
  });

  it('say how to install ffmpeg wherever the Mac records', () => {
    expect(findAudioTools(MAC).hint).toContain('brew install ffmpeg');
    expect(findAudioTools(ROBOT_WITH_THE_MACS_MICROPHONE).hint).toContain('brew install ffmpeg');
  });
});

/** A recorder that gives the frames, then stops as the outcome says, or that cannot start. */
function makeRecorder(
  outcome:
    | { readonly startError: string }
    | { readonly frames: readonly AudioFrame[]; readonly stopError?: string },
): Recorder {
  return {
    start: (onFrame) => {
      if ('startError' in outcome) {
        return Promise.resolve({ ok: false, error: outcome.startError });
      }
      for (const frame of outcome.frames) {
        onFrame(frame);
      }
      return Promise.resolve({
        ok: true,
        recording: {
          stop: () =>
            Promise.resolve(
              outcome.stopError === undefined
                ? { ok: true }
                : { ok: false, error: outcome.stopError },
            ),
          discard: () => Promise.resolve(),
        },
      });
    },
  };
}

/** What the microphone picks up in the room: frames that are not digital silence. */
const SOUND: readonly AudioFrame[] = [new Int16Array(512).fill(40)];

/** What a muted input sends. */
const DIGITAL_SILENCE: readonly AudioFrame[] = [new Int16Array(512)];

/** The checks do not wait to hear anything in these tests, as the recorders give all at once. */
const NO_PROBE_MS = 0;

describe("what the startup finds of the Mac's microphone", () => {
  it('says which settings of macOS to look at when it does not start', async () => {
    const recorder = makeRecorder({ startError: 'ffmpeg exited with code 1' });

    const problem = await findMicrophoneProblem(recorder, 'mac', NO_PROBE_MS);

    expect(problem).toBe(
      'The microphone did not start: ffmpeg exited with code 1. Allow your terminal app in ' +
        'System Settings > Privacy & Security > Microphone, then restart beni-voice.',
    );
  });

  it('says which settings of macOS to look at when it sends only silence', async () => {
    const recorder = makeRecorder({ frames: DIGITAL_SILENCE });

    const problem = await findMicrophoneProblem(recorder, 'mac', NO_PROBE_MS);

    expect(problem).toBe(
      'The microphone sends only silence. Allow your terminal app in System Settings > ' +
        'Privacy & Security > Microphone, then restart beni-voice. If it is allowed, check the ' +
        'input device and its level in System Settings > Sound.',
    );
  });

  it('finds nothing wrong with one that hears sound', async () => {
    const recorder = makeRecorder({ frames: SOUND });

    expect(await findMicrophoneProblem(recorder, 'mac', NO_PROBE_MS)).toBeNull();
  });
});

describe("what the startup finds of the robot's microphone", () => {
  /** What the presenter does for the robot: nebi-cockpit, its page, and the Wi-Fi after a power-off. */
  const WHAT_TO_DO_FOR_THE_ROBOT =
    'Check that nebi-cockpit is running and that the robot is connected from its page. After the ' +
    'robot was switched off, put it back on the Wi-Fi with: ' +
    'uv run --locked --project robot nebi setup-wifi.';

  it('says what to do for the robot, not for macOS, when it does not start', async () => {
    const recorder = makeRecorder({
      startError: "the robot's microphone gave no audio within 5 s",
    });

    const problem = await findMicrophoneProblem(recorder, 'robot', NO_PROBE_MS);

    expect(problem).toBe(
      "The robot's microphone did not start: the robot's microphone gave no audio within 5 s. " +
        WHAT_TO_DO_FOR_THE_ROBOT,
    );
    expect(problem).not.toContain('System Settings');
  });

  it('says what to do for the robot, not for macOS, when it stops as it is tried', async () => {
    const recorder = makeRecorder({
      frames: SOUND,
      stopError: "the capture stopped: nebi-cockpit's intercom closed",
    });

    const problem = await findMicrophoneProblem(recorder, 'robot', NO_PROBE_MS);

    expect(problem).toBe(
      "The robot's microphone stopped unexpectedly: the capture stopped: nebi-cockpit's " +
        `intercom closed. ${WHAT_TO_DO_FOR_THE_ROBOT}`,
    );
    expect(problem).not.toContain('System Settings');
  });

  it('says what to do for the robot, not for macOS, when it sends only silence', async () => {
    const recorder = makeRecorder({ frames: DIGITAL_SILENCE });

    const problem = await findMicrophoneProblem(recorder, 'robot', NO_PROBE_MS);

    expect(problem).toBe(`The robot's microphone sends only silence. ${WHAT_TO_DO_FOR_THE_ROBOT}`);
    expect(problem).not.toContain('System Settings');
  });

  it('finds nothing wrong with one that hears sound', async () => {
    const recorder = makeRecorder({ frames: SOUND });

    expect(await findMicrophoneProblem(recorder, 'robot', NO_PROBE_MS)).toBeNull();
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

/** A call that a fake server ran. */
interface ServerCall {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/**
 * The server of the mail, listing the tools that its source allows but for its faults, and
 * answering list_mailboxes with the listing. It records the calls that it ran, in order.
 */
function makeMailServer(
  listing: ToolResult,
  faults: ServerFaults = {},
): { readonly server: RunningToolServer; readonly calls: ServerCall[] } {
  const calls: ServerCall[] = [];
  const server: RunningToolServer = {
    ...makeServer(SOURCES.mail, faults),
    callTool: (tool, args) => {
      calls.push({ tool, args });
      return Promise.resolve(
        tool === 'list_mailboxes' ? listing : { ok: true, content: 'Nothing.' },
      );
    },
  };
  return { server, calls };
}

/**
 * What the servers of some sources came to: those that started, and why the others did not. A
 * reason alone says that the server did not start.
 */
interface Outcomes {
  readonly started?: readonly (readonly [Source, RunningToolServer])[];
  readonly failures?: readonly (readonly [Source, string | SourceFailure])[];
}

function makeSourceServers({ started = [], failures = [] }: Outcomes): SourceServers {
  return {
    started: new Map(started),
    failures: new Map(
      failures.map(([source, failure]): [Source, SourceFailure] => [
        source,
        typeof failure === 'string' ? { kind: 'start', reason: failure } : failure,
      ]),
    ),
  };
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
        [SOURCES.weather, makeServer(SOURCES.weather)],
        [SOURCES.web, makeServer(SOURCES.web)],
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

  it('names a source whose server did not start, why, and how to log in, and logs the same', () => {
    const servers = makeSourceServers({
      failures: [[SOURCES.calendar, 'mcp-twake-ai is not installed']],
    });

    expect(findSourceWarnings(servers)).toEqual([
      {
        line:
          'Twake Calendar is off, as its MCP server did not start with ' +
          'mcp-twake-ai run dav --agent beni-voice: mcp-twake-ai is not installed. ' +
          'beni-voice reads Twake through mcp-twake-ai: check that it is installed, and log in ' +
          'to Twake with: mcp-twake-ai login',
        event: 'source_unavailable',
        fields: { source: 'calendar', reason: 'mcp-twake-ai is not installed' },
      },
    ]);
  });

  it("gives the command that logs in to the chat, which is not the other services'", () => {
    const servers = makeSourceServers({
      failures: [[SOURCES.chat, 'Connection closed. It said: Matrix device not found']],
    });

    expect(findSourceWarnings(servers).map(({ line }) => line)).toEqual([
      'Twake Chat is off, as its MCP server did not start with ' +
        'mcp-twake-ai run chat --agent beni-voice: Connection closed. It said: Matrix device ' +
        'not found. beni-voice reads Twake through mcp-twake-ai: check that it is installed, ' +
        'and log in to Twake with: mcp-twake-ai login --chat --agent beni-voice',
    ]);
  });

  it("names the web when Staan's key could not be read, why, and how to add it, and logs the same", () => {
    const reason =
      'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.';
    const item = { service: 'beni-voice', account: 'staan.ai' };
    const servers = makeSourceServers({
      failures: [[SOURCES.web, { kind: 'key', item, reason }]],
    });

    expect(findSourceWarnings(servers)).toEqual([
      {
        line:
          `Staan is off, as its key could not be read from the Keychain: ${reason} ` +
          'Add it with this command, which prompts for the key: ' +
          'security add-generic-password -U -s beni-voice -a staan.ai -w',
        event: 'source_unavailable',
        fields: { source: 'web', reason },
      },
    ]);
  });

  it('gives no Twake login for a source that does not read Twake', () => {
    const reason = 'Connection closed. It said: Cannot find module';
    const servers = makeSourceServers({ failures: [[SOURCES.weather, reason]] });

    const [warning] = findSourceWarnings(servers);

    expect(warning?.line).toMatch(
      /^MET Norway is off, as its MCP server did not start with .*weather-server\.ts: Connection closed\. It said: Cannot find module\.$/,
    );
    expect(warning?.fields).toEqual({ source: 'weather', reason });
  });

  it('puts what the server said on one line, and logs the reason as it was given', () => {
    const reason =
      'Connection closed. It said: Loading module 1…\nLoading module 2…\n' +
      'Not logged in. Run: mcp-twake-ai login';
    const servers = makeSourceServers({ failures: [[SOURCES.mail, reason]] });

    const [warning] = findSourceWarnings(servers);

    expect(warning?.line).toBe(
      'Twake Mail is off, as its MCP server did not start with ' +
        'mcp-twake-ai run mail --agent beni-voice: Connection closed. It said: ' +
        'Loading module 1…; Loading module 2…; Not logged in. Run: mcp-twake-ai login. ' +
        'beni-voice reads Twake through mcp-twake-ai: check that it is installed, and log in ' +
        'to Twake with: mcp-twake-ai login',
    );
    expect(warning?.fields).toEqual({ source: 'mail', reason });
  });

  it.each(['Not logged in.', 'Not logged in'])(
    'ends what the server said, "%s", with a single period',
    (said) => {
      const servers = makeSourceServers({
        failures: [[SOURCES.calendar, `Connection closed. It said: ${said}`]],
      });

      const [warning] = findSourceWarnings(servers);

      expect(warning?.line).toContain('It said: Not logged in. beni-voice reads Twake');
    },
  );

  it('names each source that did not start, in the order of the sources', () => {
    const servers = makeSourceServers({
      failures: [
        [SOURCES.web, 'Connection closed.'],
        [SOURCES.weather, 'Connection closed.'],
        [SOURCES.chat, 'mcp-twake-ai is not installed'],
        [SOURCES.calendar, 'mcp-twake-ai is not installed'],
        [SOURCES.mail, 'mcp-twake-ai is not installed'],
      ],
    });

    expect(findSourceWarnings(servers).map(({ fields }) => fields.source)).toEqual([
      'calendar',
      'mail',
      'chat',
      'weather',
      'web',
    ]);
  });

  it('names the sources that did not start, then the tools that the others do not offer', () => {
    const servers = makeSourceServers({
      started: [[SOURCES.mail, makeServer(SOURCES.mail, { missing: ['get_email'] })]],
      failures: [
        [SOURCES.calendar, 'mcp-twake-ai is not installed'],
        [SOURCES.chat, 'mcp-twake-ai is not installed'],
      ],
    });

    expect(findSourceWarnings(servers).map(({ event, fields }) => ({ event, fields }))).toEqual([
      {
        event: 'source_unavailable',
        fields: { source: 'calendar', reason: 'mcp-twake-ai is not installed' },
      },
      {
        event: 'source_unavailable',
        fields: { source: 'chat', reason: 'mcp-twake-ai is not installed' },
      },
      {
        event: 'tool_unavailable',
        fields: { server: 'twake-mail', tool: 'get_email', reason: 'missing' },
      },
    ]);
  });
});

describe("what the startup finds of the mail's inbox", () => {
  it('asks the mail server for the inbox, and gives the id of the mailbox that it lists', async () => {
    const { server, calls } = makeMailServer({
      ok: true,
      content: JSON.stringify([
        { id: 'sent-2', name: 'Sent', role: 'sent' },
        { id: 'inbox-5', name: 'Inbox', role: 'inbox' },
      ]),
    });

    const inbox = await fetchInboxLookup(makeSourceServers({ started: [[SOURCES.mail, server]] }));

    expect(inbox).toEqual({ ok: true, id: 'inbox-5' });
    expect(calls).toEqual([{ tool: 'list_mailboxes', args: { role: 'inbox' } }]);
  });

  it('warns with the reason, and logs the same, when the call fails or times out', async () => {
    const { server } = makeMailServer({ ok: false, error: 'MCP error -32603: Secret project' });

    const inbox = await fetchInboxLookup(makeSourceServers({ started: [[SOURCES.mail, server]] }));

    expect(inbox).toEqual({
      ok: false,
      warnings: [
        {
          line:
            "Twake Mail's inbox was not found, as list_mailboxes failed or timed out. " +
            'Beni leaves the model to find it, and the model may then name unread mail from ' +
            'another mailbox.',
          event: 'inbox_not_found',
          fields: { reason: 'list_mailboxes failed or timed out' },
        },
      ],
    });
  });

  it('warns without quoting the mailboxes when the server lists no inbox', async () => {
    const { server } = makeMailServer({
      ok: true,
      content: JSON.stringify([{ id: 'sent-2', name: 'Secret project', role: 'sent' }]),
    });

    const inbox = await fetchInboxLookup(makeSourceServers({ started: [[SOURCES.mail, server]] }));

    expect(inbox.ok).toBe(false);
    expect(inbox.ok ? [] : inbox.warnings.map(({ event, fields }) => ({ event, fields }))).toEqual([
      { event: 'inbox_not_found', fields: { reason: 'list_mailboxes listed no inbox' } },
    ]);
    expect(JSON.stringify(inbox)).not.toContain('Secret project');
  });

  it.each([
    { fault: 'does not list list_mailboxes', faults: { missing: ['list_mailboxes'] } },
    {
      fault: 'lists list_mailboxes without saying that it only reads',
      faults: { mayWrite: ['list_mailboxes'] },
    },
  ])(
    'does not ask a server that $fault, and warns that it does not offer it',
    async ({ faults }) => {
      const listing = JSON.stringify([{ id: 'inbox-5', role: 'inbox' }]);
      const { server, calls } = makeMailServer({ ok: true, content: listing }, faults);

      const inbox = await fetchInboxLookup(
        makeSourceServers({ started: [[SOURCES.mail, server]] }),
      );

      expect(calls).toEqual([]);
      expect(
        inbox.ok ? [] : inbox.warnings.map(({ event, fields }) => ({ event, fields })),
      ).toEqual([
        {
          event: 'inbox_not_found',
          fields: { reason: 'its server does not offer list_mailboxes as a tool that only reads' },
        },
      ]);
    },
  );

  it('has nothing to find or to warn of when the mail is not an active source', async () => {
    const inbox = await fetchInboxLookup(makeSourceServers({}));

    expect(inbox).toEqual({ ok: false, warnings: [] });
  });

  it('leaves a mail server that did not start to the warnings of the sources', async () => {
    const servers = makeSourceServers({
      failures: [[SOURCES.mail, 'mcp-twake-ai is not installed']],
    });

    expect(await fetchInboxLookup(servers)).toEqual({ ok: false, warnings: [] });
  });
});
