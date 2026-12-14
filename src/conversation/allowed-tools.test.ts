import { describe, expect, it } from 'vitest';

import { type AllowedTools, findUnavailableTools } from './allowed-tools.ts';
import type { ToolDescription, ToolServer } from './ports.ts';

const ALLOWED: Readonly<Record<string, AllowedTools>> = {
  'twake-chat': { service: 'chat', tools: ['get_mentions', 'get_unread'] },
  'twake-mail': { service: 'mail', tools: ['search_emails', 'get_email'] },
};

/** A server that lists these tools, each with whether it says that the tool only reads. */
function makeServer(name: string, tools: Readonly<Record<string, boolean>>): ToolServer {
  return {
    name,
    tools: Object.entries(tools).map(([toolName, readOnly]): ToolDescription => ({
      name: toolName,
      description: `The ${toolName} tool.`,
      inputSchema: { type: 'object', properties: {} },
      readOnly,
    })),
    callTool: () => Promise.resolve({ ok: true, content: 'Nothing.' }),
  };
}

describe('the allowed tools that a server does not offer', () => {
  it('include one that the server does not list', () => {
    const chat = makeServer('twake-chat', { get_unread: true });

    expect(findUnavailableTools(ALLOWED, [chat])).toEqual([
      { server: 'twake-chat', tool: 'get_mentions', reason: 'missing' },
    ]);
  });

  it('include one that the server lists without saying that it only reads', () => {
    const chat = makeServer('twake-chat', { get_mentions: false, get_unread: true });

    expect(findUnavailableTools(ALLOWED, [chat])).toEqual([
      { server: 'twake-chat', tool: 'get_mentions', reason: 'may write' },
    ]);
  });

  it('are none when each server lists all of its allowed tools as only reading', () => {
    const chat = makeServer('twake-chat', { get_mentions: true, get_unread: true });
    const mail = makeServer('twake-mail', { search_emails: true, get_email: true });

    expect(findUnavailableTools(ALLOWED, [chat, mail])).toEqual([]);
  });

  it('leave out what is not allowed: the other tools of a server, and a server with none', () => {
    const chat = makeServer('twake-chat', {
      get_mentions: true,
      get_unread: true,
      send_message: false,
      react: false,
    });
    const drive = makeServer('twake-drive', { upload_file: false });

    expect(findUnavailableTools(ALLOWED, [chat, drive])).toEqual([]);
  });

  it('come server by server, as the servers are given, and tool by tool, as they are allowed', () => {
    const mail = makeServer('twake-mail', { get_email: false });
    const chat = makeServer('twake-chat', { get_unread: true });

    expect(findUnavailableTools(ALLOWED, [mail, chat])).toEqual([
      { server: 'twake-mail', tool: 'search_emails', reason: 'missing' },
      { server: 'twake-mail', tool: 'get_email', reason: 'may write' },
      { server: 'twake-chat', tool: 'get_mentions', reason: 'missing' },
    ]);
  });
});
