import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  type McpServerSettings,
  type RunningToolServer,
  startMcpToolServer,
  type ToolServerStart,
} from './mcp-tool-server.ts';

const FAKE_SERVER = fileURLToPath(new URL('fake-mcp-server.ts', import.meta.url));

const runningServers: RunningToolServer[] = [];

afterEach(async () => {
  await Promise.all(runningServers.splice(0).map((server) => server.close()));
});

/** Tries to start the fake server with these arguments, and the given settings over the defaults. */
async function tryToStartTheFake(
  args: readonly string[] = [],
  settings: Partial<McpServerSettings> = {},
): Promise<ToolServerStart> {
  const start = await startMcpToolServer({
    name: 'twake-dav',
    command: process.execPath,
    args: [FAKE_SERVER, ...args],
    startTimeoutMs: 5_000,
    startAttempts: 1,
    callTimeoutMs: 5_000,
    ...settings,
  });
  if (start.ok) {
    runningServers.push(start.server);
  }
  return start;
}

/** Starts the fake server, which the test needs running. */
async function startTheFake(settings: Partial<McpServerSettings> = {}): Promise<RunningToolServer> {
  const start = await tryToStartTheFake([], settings);
  if (!start.ok) {
    throw new Error(`the fake server did not start: ${start.error}`);
  }
  return start.server;
}

describe('an MCP tool server', () => {
  it('lists its tools, as only reading when it says so', async () => {
    const server = await startTheFake();

    expect(server.name).toBe('twake-dav');
    expect(server.tools).toEqual([
      {
        name: 'get_todays_schedule',
        description: "Lists today's events.",
        inputSchema: { type: 'object', properties: { calendar: { type: 'string' } } },
        readOnly: true,
      },
      {
        name: 'create_event',
        description: 'Creates an event.',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
        readOnly: false,
      },
      {
        name: 'search_events',
        description: 'Finds events.',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        readOnly: false,
      },
    ]);
  });

  it('runs a tool with its arguments, and returns its text', async () => {
    const server = await startTheFake();

    expect(await server.callTool('get_todays_schedule', { calendar: 'Travail' })).toEqual({
      ok: true,
      content: 'No events. {"calendar":"Travail"}',
    });
  });

  it('hands an error that the tool reports to the model, which may call it again', async () => {
    const server = await startTheFake();

    expect(await server.callTool('reports_an_error', {})).toEqual({
      ok: true,
      content: "Error: Could not understand the date range: 'demain'.",
    });
  });

  it('fails a call that the server does not answer in time', async () => {
    const server = await startTheFake({ callTimeoutMs: 200 });

    expect(await server.callTool('never_answers', {})).toEqual({
      ok: false,
      error: 'it did not answer within 0.2 s',
    });
  });

  it("gives a call its own time to answer, in place of the server's", async () => {
    const server = await startTheFake({ callTimeoutMs: 200 });

    expect(await server.callTool('answers_late', {}, { timeoutMs: 2_000 })).toEqual({
      ok: true,
      content: 'Answered late.',
    });
    expect(await server.callTool('never_answers', {}, { timeoutMs: 300 })).toEqual({
      ok: false,
      error: 'it did not answer within 0.3 s',
    });
  });

  it('starts the server with the environment it is given', async () => {
    const server = await startTheFake({ env: { BENI_VOICE_FAKE_SETTING: 'a value' } });

    expect(
      await server.callTool('reads_the_environment', { name: 'BENI_VOICE_FAKE_SETTING' }),
    ).toEqual({ ok: true, content: 'a value' });
  });

  it('fails a call when the server stops', async () => {
    const server = await startTheFake();

    expect((await server.callTool('exits', {})).ok).toBe(false);
  });

  it('says why it did not start, with the last whole lines it said', async () => {
    const start = await tryToStartTheFake(['--fail-at-start']);

    expect(start.ok).toBe(false);
    expect(!start.ok && start.error).toMatch(
      /^Connection closed\. It said: Loading module \d+…\n(Loading module \d+…\n)+Not logged in\. Run: mcp-twake-ai login$/,
    );
  });

  it('tries again to start a server that failed, as many times as allowed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'beni-voice-mcp-test-'));
    try {
      const once = await tryToStartTheFake(['--fail-at-first-start', join(dir, 'once')]);
      const twice = await tryToStartTheFake(['--fail-at-first-start', join(dir, 'twice')], {
        startAttempts: 2,
      });

      expect(once.ok).toBe(false);
      expect(twice.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says when its command is not installed', async () => {
    const start = await tryToStartTheFake([], { command: 'beni-voice-no-such-command' });

    expect(start).toEqual({ ok: false, error: 'beni-voice-no-such-command is not installed' });
  });

  it('gives up on a server that does not start in time', async () => {
    const start = await tryToStartTheFake(['--silent'], { startTimeoutMs: 200 });

    expect(start).toEqual({
      ok: false,
      error: 'it did not answer within 0.2 s. It said: fake-dav is listening on stdio',
    });
  });
});
