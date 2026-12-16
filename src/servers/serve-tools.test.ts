import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RunningToolServer } from '../adapters/mcp-tool-server.ts';
import { closeToolServers, startToolServer } from '../adapters/test-tool-servers.ts';

const FAKE_SERVER = fileURLToPath(new URL('fake-tools-server.ts', import.meta.url));

afterEach(closeToolServers);

function startTheFake(): Promise<RunningToolServer> {
  return startToolServer({ name: 'fake-tools', command: process.execPath, args: [FAKE_SERVER] });
}

describe('a server of read-only tools over stdio', () => {
  it('lists its tools as only reading, each with its description and its schema', async () => {
    const server = await startTheFake();

    expect(server.tools).toEqual([
      {
        name: 'echo',
        description: 'Says its arguments back.',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        readOnly: true,
      },
      {
        name: 'reports_an_error',
        description: 'Reports an error that the model can read.',
        inputSchema: { type: 'object' },
        readOnly: true,
      },
      {
        name: 'throws',
        description: 'Throws.',
        inputSchema: { type: 'object' },
        readOnly: true,
      },
      {
        name: 'waits_to_be_cancelled',
        description: 'Writes a file when the client gives up on its call.',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        readOnly: true,
      },
    ]);
  });

  it('runs a tool with its arguments, and returns its text', async () => {
    const server = await startTheFake();

    expect(await server.callTool('echo', { text: 'Lyon' })).toEqual({
      ok: true,
      content: '{"text":"Lyon"}',
    });
  });

  it('hands the error that a tool reports to the model, which may call it again', async () => {
    const server = await startTheFake();

    expect(await server.callTool('reports_an_error', {})).toEqual({
      ok: true,
      content: 'Error: The place is unknown.',
    });
  });

  it('reports a tool that throws as an error, and goes on serving', async () => {
    const server = await startTheFake();

    expect(await server.callTool('throws', {})).toEqual({ ok: true, content: 'Error: boom' });
    expect(await server.callTool('echo', { text: 'Lyon' })).toEqual({
      ok: true,
      content: '{"text":"Lyon"}',
    });
  });

  it('refuses a call to a tool that it does not list', async () => {
    const server = await startTheFake();

    const result = await server.callTool('deletes_everything', {});

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain('deletes_everything');
  });

  it('tells a tool when the client gives up on its call', async () => {
    const server = await startTheFake();
    const dir = mkdtempSync(join(tmpdir(), 'beni-voice-tools-test-'));
    try {
      const marker = join(dir, 'cancelled');

      const result = await server.callTool(
        'waits_to_be_cancelled',
        { path: marker },
        { timeoutMs: 300 },
      );

      expect(result).toEqual({ ok: false, error: 'it did not answer within 0.3 s' });
      await vi.waitFor(() => {
        expect(existsSync(marker)).toBe(true);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
