import { describe, expect, it } from 'vitest';

import type { ToolResult, ToolServer } from '../conversation/ports.ts';
import { fetchInboxId } from './twake-mail-inbox.ts';

/** A call that a fake server ran. */
interface ServerCall {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/**
 * A mail server that answers each call with the next of the answers, and rejects a call that it
 * has no answer for. It records the calls that it ran, in order.
 */
function makeServer(answers: readonly ToolResult[]): {
  readonly server: ToolServer;
  readonly calls: ServerCall[];
} {
  const calls: ServerCall[] = [];
  const server: ToolServer = {
    name: 'twake-mail',
    tools: [],
    callTool: (tool, args) => {
      const answer = answers[calls.length];
      calls.push({ tool, args });
      return answer === undefined
        ? Promise.reject(new Error('a call that the test did not expect'))
        : Promise.resolve(answer);
    },
  };
  return { server, calls };
}

/** What list_mailboxes gives: the mailboxes, as JSON. */
function makeListing(mailboxes: readonly unknown[]): ToolResult {
  return { ok: true, content: JSON.stringify(mailboxes) };
}

describe("what the adapter reads of Twake Mail's inbox", () => {
  it('asks for the mailbox that has the role inbox, and gives its id', async () => {
    const { server, calls } = makeServer([
      makeListing([
        { id: 'sent-2', name: 'Sent', role: 'sent' },
        { id: 'inbox-5', name: 'Inbox', role: 'inbox' },
      ]),
    ]);

    const inbox = await fetchInboxId(server);

    expect(inbox).toEqual({ ok: true, id: 'inbox-5' });
    expect(calls).toEqual([{ tool: 'list_mailboxes', args: { role: 'inbox' } }]);
  });

  it.each([
    { when: 'no mailbox has the role inbox', mailboxes: [{ id: 'sent-2', role: 'sent' }] },
    { when: 'the inbox has no id', mailboxes: [{ role: 'inbox' }] },
    { when: 'the inbox has an empty id', mailboxes: [{ id: '', role: 'inbox' }] },
    { when: 'no mailbox is listed', mailboxes: [] },
  ])('finds none when $when, and does not ask again', async ({ mailboxes }) => {
    const { server, calls } = makeServer([makeListing(mailboxes)]);

    const inbox = await fetchInboxId(server);

    expect(inbox).toEqual({ ok: false, error: 'list_mailboxes listed no inbox' });
    expect(calls).toHaveLength(1);
  });

  it.each<{ readonly what: string; readonly first: ToolResult }>([
    { what: 'fails or times out', first: { ok: false, error: 'it did not answer within 5 s' } },
    { what: 'reports an error', first: { ok: true, content: 'Error: the server is not ready' } },
    { what: 'gives nothing', first: { ok: true, content: '' } },
    { what: 'gives an object, not a list', first: { ok: true, content: '{"mailboxes":[]}' } },
  ])(
    'asks once more when the first call $what, and gives the id that the second gives',
    async ({ first }) => {
      const { server, calls } = makeServer([
        first,
        makeListing([{ id: 'inbox-5', role: 'inbox' }]),
      ]);

      const inbox = await fetchInboxId(server);

      expect(inbox).toEqual({ ok: true, id: 'inbox-5' });
      expect(calls).toHaveLength(2);
    },
  );

  it('gives up when the call fails twice, without quoting the failure', async () => {
    const failure: ToolResult = { ok: false, error: 'MCP error -32603: Secret project' };
    const { server, calls } = makeServer([failure, failure]);

    const inbox = await fetchInboxId(server);

    expect(inbox).toEqual({ ok: false, error: 'list_mailboxes failed or timed out' });
    expect(calls).toHaveLength(2);
  });

  it('gives up when the answer is no list twice, without quoting it', async () => {
    const reported: ToolResult = { ok: true, content: 'Error: Secret project is not ready' };
    const object: ToolResult = {
      ok: true,
      content: JSON.stringify({
        mailboxes: [{ id: 'inbox-5', role: 'inbox', name: 'Secret project' }],
      }),
    };
    const { server, calls } = makeServer([reported, object]);

    const inbox = await fetchInboxId(server);

    expect(inbox).toEqual({ ok: false, error: 'list_mailboxes gave no list of mailboxes' });
    expect(calls).toHaveLength(2);
  });

  it('tells why the second call gave none, whatever the first one did', async () => {
    const { server } = makeServer([
      { ok: true, content: 'Error: the server is not ready' },
      { ok: false, error: 'it did not answer within 5 s' },
    ]);

    const inbox = await fetchInboxId(server);

    expect(inbox).toEqual({ ok: false, error: 'list_mailboxes failed or timed out' });
  });
});
