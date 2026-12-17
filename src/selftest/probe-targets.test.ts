import { describe, expect, it } from 'vitest';

import { MET_NORWAY_URL, USER_AGENT } from '../servers/met-norway.ts';
import { STAAN_URL } from '../servers/staan.ts';
import {
  fetchProbeTargets,
  type LauncherFailure,
  type LauncherResult,
  type ProbeSettings,
  type RunLauncher,
} from './probe-targets.ts';

const SETTINGS: ProbeSettings = {
  llmBaseUrl: 'https://gateway.example/v1',
  gradiumUrl: 'https://voices.example/api',
  weatherUrl: 'https://weather.example',
  webUrl: 'https://search.example/v2',
};

/**
 * What `mcp-twake-ai status --print-env <service>` prints: the whole environment of the service's
 * server, with the account's address, its Matrix id and the command that gets its token among the
 * variables that the probes do not need.
 */
const LAUNCHER_OUTPUT: Readonly<Record<string, string>> = {
  dav: [
    'DAV_URL=https://calendar.twake.example/dav/',
    'DAV_HREF_PREFIX=/dav',
    "DAV_TOKEN_COMMAND='node' 'cli.js' 'token' 'dav'",
    'DAV_ORGANIZER_EMAIL=presenter@twake.example',
    'USER_LANGUAGE=fr',
  ].join('\n'),
  mail: [
    'JMAP_SESSION_URL=https://mail.twake.example/jmap/session',
    "JMAP_TOKEN_COMMAND='node' 'cli.js' 'token' 'mail'",
    'USER_LANGUAGE=fr',
  ].join('\n'),
  chat: [
    'MATRIX_USER_ID=@presenter:twake.example',
    "MATRIX_TOKEN_COMMAND='node' 'cli.js' 'token' 'chat' '--agent' 'beni-voice'",
    'MATRIX_HOMESERVER_URL=https://chat.twake.example/',
    'TOM_URL=https://tom.twake.example/',
  ].join('\n'),
};

/** A launcher that answers each service with its output, or with its failure, and keeps its calls. */
function makeLauncher(
  answers: Readonly<Record<string, LauncherResult>>,
  calls: string[] = [],
): RunLauncher {
  return (command, args) => {
    calls.push([command, ...args].join(' '));
    const answer = answers[args[2] ?? ''];
    return Promise.resolve(answer ?? { ok: false, failure: { kind: 'exit', code: 1 } });
  };
}

function makeOutputs(
  changes: Readonly<Record<string, LauncherResult>> = {},
): Record<string, LauncherResult> {
  const outputs = Object.fromEntries(
    Object.entries(LAUNCHER_OUTPUT).map(([service, output]) => [
      service,
      { ok: true, stdout: `${output}\n` } satisfies LauncherResult,
    ]),
  );
  return { ...outputs, ...changes };
}

describe('the services that the end-to-end tests call', () => {
  it('are the language model, the three Twake services, MET Norway, Staan and Gradium', async () => {
    const found = await fetchProbeTargets(SETTINGS, makeLauncher(makeOutputs()));

    expect(found.notes).toEqual([]);
    expect(found.targets.map(({ id, label, url }) => ({ id, label, url }))).toEqual([
      {
        id: 'llm',
        label: "the language model's gateway",
        url: 'https://gateway.example/v1/models',
      },
      { id: 'calendar', label: 'Twake Calendar', url: 'https://calendar.twake.example/dav/' },
      { id: 'mail', label: 'Twake Mail', url: 'https://mail.twake.example/jmap/session' },
      {
        id: 'chat',
        label: 'Twake Chat',
        url: 'https://chat.twake.example/_matrix/client/versions',
      },
      { id: 'weather', label: 'MET Norway', url: 'https://weather.example/' },
      { id: 'web', label: 'Staan', url: 'https://search.example/' },
      { id: 'gradium', label: 'Gradium', url: 'https://voices.example/' },
    ]);
  });

  it('ask MET Norway, Staan and Gradium at the root of their hosts, for no forecast, search or voice', async () => {
    const found = await fetchProbeTargets(
      { ...SETTINGS, weatherUrl: MET_NORWAY_URL, webUrl: STAAN_URL },
      makeLauncher(makeOutputs()),
    );

    const thirdParties = found.targets.filter((target) =>
      ['weather', 'web', 'gradium'].includes(target.id),
    );
    expect(thirdParties.map((target) => target.url)).toEqual([
      'https://api.met.no/',
      'https://api.staan.ai/',
      'https://voices.example/',
    ]);
  });

  it('name the app to MET Norway alone, with the User-Agent that the weather server sends it', async () => {
    const found = await fetchProbeTargets(SETTINGS, makeLauncher(makeOutputs()));

    expect(found.targets.map((target) => [target.id, target.userAgent])).toEqual([
      ['llm', null],
      ['calendar', null],
      ['mail', null],
      ['chat', null],
      ['weather', USER_AGENT],
      ['web', null],
      ['gradium', null],
    ]);
  });

  it('are asked of the launcher for the agent that starts the servers of the tests', async () => {
    const calls: string[] = [];

    await fetchProbeTargets(SETTINGS, makeLauncher(makeOutputs(), calls));

    expect(calls.toSorted()).toEqual([
      'mcp-twake-ai status --print-env chat --agent beni-voice',
      'mcp-twake-ai status --print-env dav --agent beni-voice',
      'mcp-twake-ai status --print-env mail --agent beni-voice',
    ]);
  });

  it("keep nothing of what the launcher prints but the services' addresses", async () => {
    const found = await fetchProbeTargets(SETTINGS, makeLauncher(makeOutputs()));

    const kept = JSON.stringify(found);
    expect(kept).not.toMatch(/presenter|TOKEN|token|ORGANIZER|MATRIX_USER_ID|tom\.twake/);
  });

  it('have no credentials, no query and no fragment, whatever their settings carry', async () => {
    const found = await fetchProbeTargets(
      {
        llmBaseUrl: 'https://user:secret@gateway.example/v1?key=abc#top',
        gradiumUrl: 'https://user:secret@voices.example/api?key=abc#top',
        weatherUrl: 'https://user:secret@weather.example/?key=abc#top',
        webUrl: 'https://user:secret@search.example/v2?key=abc#top',
      },
      makeLauncher(
        makeOutputs({
          dav: {
            ok: true,
            stdout: 'DAV_URL=https://user:secret@calendar.twake.example/dav/?k=v#x\n',
          },
        }),
      ),
    );

    expect(found.targets.map((target) => target.url)).toEqual([
      'https://gateway.example/v1/models',
      'https://calendar.twake.example/dav/',
      'https://mail.twake.example/jmap/session',
      'https://chat.twake.example/_matrix/client/versions',
      'https://weather.example/',
      'https://search.example/',
      'https://voices.example/',
    ]);
  });

  it('are asked at the base URL of the language model with or without its last slash', async () => {
    const found = await fetchProbeTargets(
      { ...SETTINGS, llmBaseUrl: 'https://gateway.example/v1/' },
      makeLauncher(makeOutputs()),
    );

    expect(found.targets[0]?.url).toBe('https://gateway.example/v1/models');
  });

  it('keep the port of an address, as the tests do with their fake services', async () => {
    const found = await fetchProbeTargets(
      { ...SETTINGS, weatherUrl: 'http://127.0.0.1:8080', webUrl: 'http://127.0.0.1:8081/v2' },
      makeLauncher(makeOutputs()),
    );

    expect(found.targets.map((target) => target.url).slice(4, 6)).toEqual([
      'http://127.0.0.1:8080/',
      'http://127.0.0.1:8081/',
    ]);
  });
});

describe('a Twake service whose address cannot be found', () => {
  const FAILURES: readonly (readonly [LauncherFailure, string])[] = [
    [{ kind: 'not installed' }, 'the launcher is not installed'],
    [{ kind: 'not started' }, 'the launcher could not be started'],
    [{ kind: 'timeout', afterMs: 15_000 }, 'the launcher did not answer in 15 s'],
    [{ kind: 'exit', code: 2 }, 'the launcher gave no address (exit code 2)'],
    [{ kind: 'signal', signal: 'SIGTERM' }, 'the launcher gave no address (stopped by SIGTERM)'],
  ];

  it.each(FAILURES)(
    'is left out when the launcher failed, in fixed words, and the others are still probed: %j',
    async (failure, why) => {
      const found = await fetchProbeTargets(
        SETTINGS,
        makeLauncher(makeOutputs({ chat: { ok: false, failure } })),
      );

      expect(found.notes).toEqual([`Twake Chat is not probed: ${why}.`]);
      expect(found.targets.map((target) => target.id)).toEqual([
        'llm',
        'calendar',
        'mail',
        'weather',
        'web',
        'gradium',
      ]);
    },
  );

  it('is left out, with the others, when the launcher is not installed', async () => {
    const missing: LauncherResult = { ok: false, failure: { kind: 'not installed' } };

    const found = await fetchProbeTargets(
      SETTINGS,
      makeLauncher({ dav: missing, mail: missing, chat: missing }),
    );

    expect(found.notes).toEqual([
      'Twake Calendar is not probed: the launcher is not installed.',
      'Twake Mail is not probed: the launcher is not installed.',
      'Twake Chat is not probed: the launcher is not installed.',
    ]);
    expect(found.targets.map((target) => target.id)).toEqual(['llm', 'weather', 'web', 'gradium']);
  });

  it('is left out, without a word of what the launcher printed, when it prints no address', async () => {
    const found = await fetchProbeTargets(
      SETTINGS,
      makeLauncher(
        makeOutputs({
          mail: {
            ok: true,
            stdout: 'JMAP_SESSION_URL=\nJMAP_TOKEN_COMMAND=secret-command\nUSER_LANGUAGE=fr\n',
          },
        }),
      ),
    );

    expect(found.notes).toEqual(['Twake Mail is not probed: the launcher gave no address.']);
  });

  it('is left out when its address is not a web address', async () => {
    const found = await fetchProbeTargets(
      SETTINGS,
      makeLauncher(makeOutputs({ dav: { ok: true, stdout: 'DAV_URL=file:///etc/hosts\n' } })),
    );

    expect(found.notes).toEqual([
      'Twake Calendar is not probed: its address is not a web address.',
    ]);
  });
});

describe('a service that the config gives the address of', () => {
  it('is left out, with the others still probed, when the config could not be read', async () => {
    const found = await fetchProbeTargets(
      { ...SETTINGS, llmBaseUrl: null, gradiumUrl: null },
      makeLauncher(makeOutputs()),
    );

    expect(found.notes).toEqual([
      "the language model's gateway is not probed: the config could not be read.",
      'Gradium is not probed: the config could not be read.',
    ]);
    expect(found.targets.map((target) => target.id)).toEqual([
      'calendar',
      'mail',
      'chat',
      'weather',
      'web',
    ]);
  });

  it('is left out, without the address in the note, when it is not a web address', async () => {
    const found = await fetchProbeTargets(
      { ...SETTINGS, llmBaseUrl: 'not a url, but secret', gradiumUrl: 'ftp://voices.example/api' },
      makeLauncher(makeOutputs()),
    );

    expect(found.notes).toEqual([
      "the language model's gateway is not probed: its address is not a web address.",
      'Gradium is not probed: its address is not a web address.',
    ]);
    expect(found.targets.map((target) => target.id)).toEqual([
      'calendar',
      'mail',
      'chat',
      'weather',
      'web',
    ]);
  });
});
