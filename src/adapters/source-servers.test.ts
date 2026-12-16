import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { SOURCES } from '../conversation/sources.ts';
import type { RunningToolServer } from './mcp-tool-server.ts';
import { startSourceServers } from './source-servers.ts';

const FAKE_SERVER = fileURLToPath(new URL('fake-mcp-server.ts', import.meta.url));

const runningServers: RunningToolServer[] = [];

afterEach(async () => {
  await Promise.all(runningServers.splice(0).map((server) => server.close()));
});

describe('the servers of the sources', () => {
  it('start for the sources that can, and say why the others cannot', async () => {
    const calendar = { ...SOURCES.calendar, command: process.execPath, args: [FAKE_SERVER] };
    const mail = {
      ...SOURCES.mail,
      command: process.execPath,
      args: [FAKE_SERVER, '--fail-at-start'],
    };
    const chat = { ...SOURCES.chat, command: 'beni-voice-no-such-command', args: [] };

    const servers = await startSourceServers([calendar, mail, chat], 5_000);
    runningServers.push(...servers.started.values());

    expect([...servers.started.keys()]).toEqual([calendar]);
    expect(servers.started.get(calendar)?.name).toBe('twake-dav');
    expect([...servers.failures.keys()]).toEqual([mail, chat]);
    expect(servers.failures.get(mail)).toContain('Not logged in. Run: mcp-twake-ai login');
    expect(servers.failures.get(chat)).toBe('beni-voice-no-such-command is not installed');
  });
});
