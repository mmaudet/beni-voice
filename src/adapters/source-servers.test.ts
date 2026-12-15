import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { type Source, SOURCES } from '../conversation/sources.ts';
import { API_KEY_ENV } from '../server-env.ts';
import { startSourceServers } from './source-servers.ts';
import { closeToolServers, keepToolServers } from './test-tool-servers.ts';

const FAKE_SERVER = fileURLToPath(new URL('fake-mcp-server.ts', import.meta.url));

afterEach(closeToolServers);

/** A source of Twake whose server starts with this command, in place of the launcher. */
function makeSourceStartedBy(source: Source, command: string, args: readonly string[]): Source {
  return { ...source, launch: { kind: 'twake', command, args, loginArgs: [] } };
}

describe('the servers of the sources', () => {
  it('start for the sources that can, and say why the others cannot', async () => {
    const calendar = makeSourceStartedBy(SOURCES.calendar, process.execPath, [FAKE_SERVER]);
    const mail = makeSourceStartedBy(SOURCES.mail, process.execPath, [
      FAKE_SERVER,
      '--fail-at-start',
    ]);
    const chat = makeSourceStartedBy(SOURCES.chat, 'beni-voice-no-such-command', []);

    const servers = await startSourceServers([calendar, mail, chat], 5_000);
    keepToolServers(servers.started.values());

    expect([...servers.started.keys()]).toEqual([calendar]);
    expect(servers.started.get(calendar)?.name).toBe('twake-dav');
    expect([...servers.failures.keys()]).toEqual([mail, chat]);
    expect(servers.failures.get(mail)).toContain('Not logged in. Run: mcp-twake-ai login');
    expect(servers.failures.get(chat)).toBe('beni-voice-no-such-command is not installed');
  });

  it('start the script of a server of beni-voice with Node, which says what it lacks', async () => {
    const servers = await startSourceServers([SOURCES.weather], 5_000);
    keepToolServers(servers.started.values());

    expect([...servers.started.keys()]).toEqual([]);
    expect(servers.failures.get(SOURCES.weather)).toContain(API_KEY_ENV);
  });
});
