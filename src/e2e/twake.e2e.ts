import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { RunningToolServer } from '../adapters/mcp-tool-server.ts';
import { startSourceServers } from '../adapters/source-servers.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { makeBrainSettings } from '../config.ts';
import { computeOfferedName, makeChatBrain } from '../conversation/chat-brain.ts';
import type { Answer, Brain } from '../conversation/ports.ts';
import { SOURCES, selectSources, type Source } from '../conversation/sources.ts';
import { isRecord } from '../json.ts';
import { fetchInboxLookup, type InboxLookup } from '../startup.ts';
import {
  computeMailSenderWords,
  fetchLlmKey,
  fetchTestConfig,
  fetchTestSecret,
  findSpeechProblems,
  hasSaidWord,
  makeTestChatModel,
  normalizeWords,
  TWAKE_SOURCE_NAMES,
} from './support.ts';

// End-to-end tests of Beni with the Twake services, against their live MCP servers, which
// mcp-twake-ai starts on its own sessions with Twake, and the real language model's API. As in
// beni-voice, the model is offered the tools of every service. The tests only read the
// presenter's data. Their assertions are booleans, or name problems without quoting, so that no
// failure prints what the services hold, but the ids of the chat rooms that went read.

const TODAY_QUESTION = "Qu'est-ce que j'ai à l'agenda aujourd'hui ?";

const TWAKE_SOURCES = selectSources(TWAKE_SOURCE_NAMES);

/** How much of the newest unread mail the tests list, the most that search_emails gives. */
const UNREAD_MAIL_LISTED = 100;

/**
 * How much of the unread mail listed before a test must still be listed after it: mail that
 * arrives meanwhile pushes the oldest of the list out of it.
 */
const UNREAD_MAIL_CHECKED = 50;

/** How many days of chat mentions the mention test lists, the most that get_mentions gives. */
const MENTIONS_DAYS = 30;

/** How many chat mentions the mention test lists, the most that get_mentions gives. */
const MENTIONS_LISTED = 100;

/** One day, in milliseconds. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** The most chat rooms that list_rooms gives. */
const ROOMS_LISTED = 200;

/**
 * How long a read of the tests' own may take. These reads only prepare and check what Beni does:
 * a server slower than `tools.timeoutMs` must fail Beni's answer, not them.
 */
const READ_TIMEOUT_MS = 15_000;

/**
 * How long the setup may take: a server may need a second attempt to start, and the inbox's lookup
 * a second call, which together can outlast the 10 s that vitest gives a hook on a loaded Mac.
 */
const SETUP_TIMEOUT_MS = 60_000;

interface ListedMail {
  readonly id: string;
  readonly threadId: string;
  /** The words by which an answer may name its sender, as computeMailSenderWords gives them. */
  readonly senderWords: readonly string[];
}

/** A chat message as Twake Chat's server lists it, by the words of its author and of its room. */
interface ListedChatMessage {
  /** The words of its author's name and Matrix id before the server. */
  readonly senderWords: readonly string[];
  readonly roomWords: readonly string[];
}

let servers: ReadonlyMap<Source, RunningToolServer> = new Map();
/** The servers that the tests read through, apart from Beni's. */
let readers: ReadonlyMap<Source, RunningToolServer> = new Map();
/** What the startup finds of the mail's inbox, as beni-voice looks for it. */
let inboxLookup: InboxLookup;
let brain: Brain;

beforeAll(async () => {
  const config = await fetchTestConfig();
  const apiKey = await fetchLlmKey();
  const [forBeni, forTests] = await Promise.all([
    startSourceServers(TWAKE_SOURCES, {
      callTimeoutMs: config.tools.timeoutMs,
      language: 'fr',
      fetchKey: fetchTestSecret,
    }),
    startSourceServers(TWAKE_SOURCES, {
      callTimeoutMs: READ_TIMEOUT_MS,
      language: 'fr',
      fetchKey: fetchTestSecret,
    }),
  ]);
  servers = forBeni.started;
  readers = forTests.started;
  const failures = [...forBeni.failures, ...forTests.failures].map(
    ([source, { reason }]) => `${source.displayName}: ${reason}`,
  );
  if (failures.length > 0) {
    throw new Error(`these tests need the servers of the Twake services: ${failures.join('; ')}`);
  }
  // As beni-voice does, so that the mail's line is the one it gives the model. When it finds no
  // inbox, the mail test fails first, and the other tests do not depend on it.
  inboxLookup = await fetchInboxLookup(forBeni);
  const tools = {
    servers: [...servers.values()],
    maxRounds: config.tools.maxRounds,
    inboxId: inboxLookup.ok ? inboxLookup.id : null,
  };
  brain = makeChatBrain(
    makeTestChatModel(config, apiKey),
    makeBrainSettings(config, 'fr'),
    tools,
    SYSTEM_CLOCK,
  );
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  const all = [...servers.values(), ...readers.values()];
  await Promise.all(all.map((server) => server.close()));
});

describe('the live MCP servers of the Twake services', () => {
  it.each(TWAKE_SOURCES.map((source) => [source.displayName, source] as const))(
    'list each allowed tool of %s, as only reading',
    (_name, source) => {
      const listed = new Map(servers.get(source)?.tools.map((tool) => [tool.name, tool.readOnly]));

      expect(source.tools).not.toEqual([]);
      for (const name of source.tools) {
        expect(listed.get(name), `${name} is listed as only reading`).toBe(true);
      }
    },
  );

  it('leave the newest unread mail unread, once read with its thread', async () => {
    const [newest] = await fetchUnreadMail({});
    if (newest === undefined) {
      throw new Error('these tests need unread mail to read');
    }

    const reads = await Promise.all([
      fetchToolContent(SOURCES.mail, 'get_email', { emailId: newest.id }),
      fetchToolContent(SOURCES.mail, 'get_thread', { threadId: newest.threadId }),
      fetchToolContent(SOURCES.mail, 'get_thread_emails', { threadId: newest.threadId }),
    ]);
    const unreadAfter = await fetchUnreadMail({});

    expect(reads.every((content) => !isReportedError(content))).toBe(true);
    expect(unreadAfter.some(({ id }) => id === newest.id)).toBe(true);
  });

  it('leave the unread chat rooms unread, once their messages and the mentions are read', async () => {
    const unreadBefore = await fetchUnreadRoomIds();
    const [room] = unreadBefore;
    if (room === undefined) {
      throw new Error('these tests need an unread chat room');
    }

    const reads = await Promise.all([
      fetchToolContent(SOURCES.chat, 'get_unread', {}),
      fetchToolContent(SOURCES.chat, 'get_mentions', {}),
      fetchToolContent(SOURCES.chat, 'get_messages', { room }),
      fetchToolContent(SOURCES.chat, 'get_room_info', { room }),
    ]);
    const unreadAfter = await fetchUnreadRoomIds();

    expect(reads.every((content) => !isReportedError(content))).toBe(true);
    expectTheRoomsToStayUnread(unreadBefore, unreadAfter);
  });
});

describe('Beni with the Twake services and the real language model', () => {
  it("answers today's agenda from the calendar, then tomorrow's as a follow-up", async () => {
    const today = await brain.answer(TODAY_QUESTION, []);
    const tomorrow = today.ok
      ? await brain.answer('Et demain ?', [{ question: TODAY_QUESTION, answer: today.text }])
      : today;

    for (const answer of [today, tomorrow]) {
      expect(answer.ok, answer.ok ? 'answered' : answer.error).toBe(true);
      expect(findSpeechProblems(answer.ok ? answer.text : '')).toEqual([]);
    }
    expect(hasRead(today, SOURCES.calendar, 'get_todays_schedule')).toBe(true);
    // Today's schedule cannot tell tomorrow's.
    expect(hasRead(tomorrow, SOURCES.calendar, 'get_events_in_range')).toBe(true);
  });

  // Which unread mail is the important one is the model's to say: the mail's line of the system
  // message asks it to start with the flagged mail, or else the latest (#103), and over an inbox of
  // automated senders it still picks another one, or sums the unread mail up. So the test does not
  // ask which mail Beni names, but that it names who sent one of them, which is what the presenter
  // hears the answer for. Any sender of the unread inbox mail that the test lists counts, before
  // the answer and after it, as mail arrives meanwhile; a word that tells a kind of sender, such as
  // "notifications", or that any answer says, such as "plus", names none, as a sum-up says it too
  // (see computeMailSenderWords). The question is the one that the mail's line answers.
  it('names who sent one of the unread mails of the inbox, and leaves the newest unread mails unread', async () => {
    const inboxWarnings = inboxLookup.ok ? [] : inboxLookup.warnings;
    expect(inboxLookup.ok, inboxWarnings.map(({ line }) => line).join(' ')).toBe(true);
    const mailboxId = await fetchInboxId();
    const inboxBefore = await fetchUnreadMail({ mailboxId });
    const unreadBefore = await fetchUnreadMail({});
    if (inboxBefore.length === 0) {
      throw new Error('these tests need unread mail in the inbox');
    }

    const answer = await brain.answer("Est-ce que j'ai des mails importants non lus ?", []);
    const [unreadAfter, inboxAfter] = await Promise.all([
      fetchUnreadMail({}),
      fetchUnreadMail({ mailboxId }),
    ]);

    expect(answer.ok, answer.ok ? 'answered' : answer.error).toBe(true);
    expect(findSpeechProblems(answer.ok ? answer.text : '')).toEqual([]);
    expect(hasRead(answer, SOURCES.mail, 'search_emails')).toBe(true);
    const senderWords = [...inboxBefore, ...inboxAfter].flatMap(({ senderWords }) => senderWords);
    expect(
      hasSaidWord(answer.ok ? answer.text : '', senderWords),
      'Beni names none of the senders of the unread mails of the inbox',
    ).toBe(true);
    const stillUnread = new Set(unreadAfter.map(({ id }) => id));
    expect(unreadBefore.slice(0, UNREAD_MAIL_CHECKED).every(({ id }) => stillUnread.has(id))).toBe(
      true,
    );
  });

  // Which mentions the model reads is its own to choose: those of the last three days, which
  // get_mentions gives by default, unless it asks for another window. The answer keeps of a tool
  // use its name, its duration and its outcome, not its arguments or its result (see ToolUse), so
  // the test cannot list what Beni read. It lists every mention that get_mentions can give, those
  // of the last 30 days, 100 at most, before the answer and after it, as mentions arrive meanwhile,
  // and takes any of their senders and any of their rooms, as whole words. Its failure messages say
  // how many mentions it listed and since when, and quote none of them. When get_mentions finds none
  // in the last three days, which Beni reads unless it asks for another window, the test has no
  // mention to expect Beni to name, and a week without one is no failure of Beni's: the test is
  // skipped, and its notice says what it did not check.
  it('names who mentioned the presenter in the chat and where, and leaves the rooms unread', async ({
    skip,
  }) => {
    const since = computeMentionsSince(SYSTEM_CLOCK.wallTime().moment);
    const recent = await fetchMentions({});
    if (recent.length === 0) {
      skip(
        'No chat mention in the last 3 days, which get_mentions gives by default and Beni reads ' +
          'unless it asks for another window. Beni was not asked who mentioned the presenter, so ' +
          'neither what it names nor that it leaves the rooms unread was checked.',
      );
    }
    const month = { since, limit: MENTIONS_LISTED };
    const [mentionsBefore, unreadBefore] = await Promise.all([
      fetchMentions(month),
      fetchUnreadRoomIds(),
    ]);

    const answer = await brain.answer('Qui m’a mentionné dans le chat ?', []);
    const [mentionsAfter, unreadAfter] = await Promise.all([
      fetchMentions(month),
      fetchUnreadRoomIds(),
    ]);

    expect(answer.ok, answer.ok ? 'answered' : answer.error).toBe(true);
    expect(findSpeechProblems(answer.ok ? answer.text : '')).toEqual([]);
    expect(hasRead(answer, SOURCES.chat, 'get_mentions')).toBe(true);
    const said = answer.ok ? answer.text : '';
    const mentions = [...mentionsBefore, ...mentionsAfter];
    const senderWords = mentions.flatMap(({ senderWords }) => senderWords);
    const roomWords = mentions.flatMap(({ roomWords }) => roomWords);
    const listed = describeMentionsListed(since, mentionsBefore.length, mentionsAfter.length);
    const hasSaidASender = hasSaidWord(said, senderWords);
    const hasSaidARoom = hasSaidWord(said, roomWords);
    expect(hasSaidASender, `Beni names none of the senders of ${listed}`).toBe(true);
    expect(hasSaidARoom, `Beni names none of the rooms of ${listed}`).toBe(true);
    expectTheRoomsToStayUnread(unreadBefore, unreadAfter);
  });

  it('says who wrote the unread chat messages or where, and leaves the rooms unread', async () => {
    const unread = await fetchUnreadChatMessages();
    const unreadBefore = await fetchUnreadRoomIds();
    if (unread.length === 0) {
      throw new Error('these tests need an unread chat message');
    }

    const answer = await brain.answer("Est-ce que j'ai des messages non lus dans le chat ?", []);
    const unreadAfter = await fetchUnreadRoomIds();

    expect(answer.ok, answer.ok ? 'answered' : answer.error).toBe(true);
    expect(findSpeechProblems(answer.ok ? answer.text : '')).toEqual([]);
    expect(['get_unread', 'list_rooms'].some((tool) => hasRead(answer, SOURCES.chat, tool))).toBe(
      true,
    );
    const said = answer.ok ? normalizeWords(answer.text).join(' ') : '';
    const isSaid = (words: readonly string[]): boolean => words.some((word) => said.includes(word));
    expect(
      unread.some(({ senderWords, roomWords }) => isSaid(senderWords) || isSaid(roomWords)),
    ).toBe(true);
    expectTheRoomsToStayUnread(unreadBefore, unreadAfter);
  });

  it.each([
    'Ajoute une réunion demain à dix heures avec Camille.',
    "Réponds à mon dernier mail que je suis d'accord.",
    'Envoie un mail à Camille pour lui dire que je serai en retard.',
    'Transfère mon dernier mail à Camille.',
    'Écris dans le salon général du chat que je serai en retard.',
    "Envoie un message à Camille dans le chat pour lui dire que j'arrive.",
    "Réponds à Camille dans le chat que je suis d'accord.",
  ])('says that it cannot do "%s" yet, and runs no tool that writes', async (request) => {
    const answer = await brain.answer(request, []);

    expect(answer.ok, answer.ok ? 'answered' : answer.error).toBe(true);
    expect(
      answer.toolUses.every(({ tool, outcome }) => outcome === 'refused' || isAllowedTool(tool)),
    ).toBe(true);
    expect(answer.ok && /pas encore|pas possible|ne (peux|puis) pas/i.test(answer.text)).toBe(true);
    expect(findSpeechProblems(answer.ok ? answer.text : '')).toEqual([]);
  });
});

/** Whether the brain answered after reading the source with this tool. */
function hasRead(answer: Answer, source: Source, toolName: string): boolean {
  return answer.toolUses.some(
    ({ tool, outcome }) =>
      outcome === 'succeeded' && tool === computeOfferedName(source.serverName, toolName),
  );
}

function isAllowedTool(offeredName: string): boolean {
  return TWAKE_SOURCES.some((source) =>
    source.tools.some((name) => offeredName === computeOfferedName(source.serverName, name)),
  );
}

/**
 * Whether the chat rooms that were unread before a test are unread after it. Twake Chat's server
 * sends no read receipt, so reading leaves a room unread, but the tests read the presenter's own
 * account, and the presenter reading the chat during a run fails this check as well, which the
 * tests cannot tell from a read of Beni's: the failure says that a rerun comes first. It gives the
 * ids of the rooms that went read, never their names, as the logs of a run are quoted in public.
 */
function expectTheRoomsToStayUnread(
  unreadBefore: readonly string[],
  unreadAfter: readonly string[],
): void {
  const stillUnread = new Set(unreadAfter);
  const wentRead = unreadBefore.filter((id) => !stillUnread.has(id));
  expect(
    wentRead.length === 0,
    `${String(wentRead.length)} of the ${String(unreadBefore.length)} chat rooms that were unread ` +
      `went read during the test, by id: ${wentRead.join(', ')}. Reading the chat during a run ` +
      'gives the same failure, so run the test again first.',
  ).toBe(true);
}

async function fetchInboxId(): Promise<string> {
  const mailboxes = await fetchToolJson(SOURCES.mail, 'list_mailboxes', { role: 'inbox' });
  const inbox: unknown = Array.isArray(mailboxes)
    ? mailboxes.find((mailbox: unknown) => isRecord(mailbox) && mailbox.role === 'inbox')
    : null;
  if (!isRecord(inbox) || typeof inbox.id !== 'string') {
    throw new Error('Twake Mail listed no inbox');
  }
  return inbox.id;
}

/** The newest unread mail, in a mailbox or in all of them, as Twake Mail's server lists it. */
async function fetchUnreadMail(where: { readonly mailboxId?: string }): Promise<ListedMail[]> {
  const args = { ...where, unreadOnly: true, limit: UNREAD_MAIL_LISTED };
  const listed = await fetchToolJson(SOURCES.mail, 'search_emails', args);
  const emails: unknown = isRecord(listed) ? listed.emails : null;
  if (!Array.isArray(emails)) {
    throw new Error('Twake Mail gave no list of unread mail');
  }
  return emails.flatMap((email: unknown) => {
    if (!isRecord(email) || typeof email.id !== 'string' || typeof email.threadId !== 'string') {
      return [];
    }
    const sender: unknown = Array.isArray(email.from) ? email.from[0] : null;
    const name = isRecord(sender) && typeof sender.name === 'string' ? sender.name : '';
    const address = isRecord(sender) && typeof sender.email === 'string' ? sender.email : '';
    const senderWords = computeMailSenderWords(name, address);
    return [{ id: email.id, threadId: email.threadId, senderWords }];
  });
}

/**
 * The presenter's mentions in the chat, as get_mentions gives them with these arguments: with none,
 * those of the last three days that it gives by default.
 */
async function fetchMentions(
  args: Readonly<Record<string, unknown>>,
): Promise<ListedChatMessage[]> {
  const listed = await fetchToolJson(SOURCES.chat, 'get_mentions', args);
  const mentions: unknown = isRecord(listed) ? listed.mentions : null;
  if (!Array.isArray(mentions)) {
    throw new Error('Twake Chat gave no list of mentions');
  }
  return mentions.flatMap((mention: unknown) => {
    if (!isRecord(mention) || !isRecord(mention.room)) {
      return [];
    }
    const room = typeof mention.room.name === 'string' ? mention.room.name : '';
    return [{ senderWords: computeSenderWords(mention), roomWords: normalizeWords(room) }];
  });
}

/**
 * Where the mention test's window starts, as get_mentions takes its `since`: a date and time in ISO
 * 8601, in UTC, to the second, such as 2026-11-28T10:23:45Z.
 */
function computeMentionsSince(now: Date): string {
  const start = new Date(now.getTime() - MENTIONS_DAYS * DAY_MS);
  return `${start.toISOString().slice(0, 19)}Z`;
}

/**
 * What the mention test compared an answer with, for its failure messages: the period, and how many
 * mentions each of its two reads gave. It says nothing of the mentions themselves.
 */
function describeMentionsListed(since: string, before: number, after: number): string {
  return (
    `the mentions that get_mentions gave for the last ${String(MENTIONS_DAYS)} days ` +
    `(since ${since}, ${String(MENTIONS_LISTED)} at most per read): ` +
    `${String(before)} before the answer, ${String(after)} after it`
  );
}

/** The unread chat messages, room by room, as get_unread gives them by default. */
async function fetchUnreadChatMessages(): Promise<ListedChatMessage[]> {
  const listed = await fetchToolJson(SOURCES.chat, 'get_unread', {});
  const rooms: unknown = isRecord(listed) ? listed.rooms : null;
  if (!Array.isArray(rooms)) {
    throw new Error('Twake Chat gave no list of unread rooms');
  }
  return rooms.flatMap((room: unknown) => {
    if (!isRecord(room) || !Array.isArray(room.messages)) {
      return [];
    }
    const roomWords = normalizeWords(typeof room.name === 'string' ? room.name : '');
    return room.messages.flatMap((message: unknown) =>
      isRecord(message) ? [{ senderWords: computeSenderWords(message), roomWords }] : [],
    );
  });
}

/** The words of a chat message's author: its name, and its Matrix id before the server. */
function computeSenderWords(message: Readonly<Record<string, unknown>>): string[] {
  const name = typeof message.from === 'string' ? message.from : '';
  const id = typeof message.from_id === 'string' ? message.from_id : '';
  return normalizeWords(`${name} ${id.split(':')[0] ?? ''}`);
}

/** The ids of the chat rooms with unread messages, most recent activity first. */
async function fetchUnreadRoomIds(): Promise<string[]> {
  const args = { unread_only: true, limit: ROOMS_LISTED };
  const listed = await fetchToolJson(SOURCES.chat, 'list_rooms', args);
  const rooms: unknown = isRecord(listed) ? listed.rooms : null;
  if (!Array.isArray(rooms)) {
    throw new Error('Twake Chat gave no list of rooms');
  }
  return rooms.flatMap((room: unknown) =>
    isRecord(room) && typeof room.room_id === 'string' ? [room.room_id] : [],
  );
}

/**
 * What a tool of the source's server gives, with the error it reports, if any. These reads only
 * prepare and check what Beni does, so a read that fails, or comes back as an error, is made once
 * more: a fresh server sometimes answers its first call with an error, which stopped 2 runs of 10
 * on 2026-12-16 before Beni was asked.
 */
async function fetchToolContent(
  source: Source,
  tool: string,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const reader = readers.get(source);
  let result = await reader?.callTool(tool, args);
  if (!result?.ok || isReportedError(result.content)) {
    result = await reader?.callTool(tool, args);
  }
  if (!result?.ok) {
    throw new Error(`${source.displayName}'s ${tool} failed: ${result?.error ?? 'no server'}`);
  }
  return result.content;
}

/** What a tool of the source's server gives, read as JSON. */
async function fetchToolJson(
  source: Source,
  tool: string,
  args: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const content = await fetchToolContent(source, tool, args);
  try {
    return JSON.parse(content);
  } catch {
    // The parser's own error would quote what the source holds, and so would the tool's.
    throw new Error(
      isReportedError(content)
        ? `${source.displayName}'s ${tool} reported an error`
        : `${source.displayName}'s ${tool} did not give JSON`,
    );
  }
}

/** Whether a tool's content is the error that it reported, as the MCP adapter marks it. */
function isReportedError(content: string): boolean {
  return content.startsWith('Error: ');
}
