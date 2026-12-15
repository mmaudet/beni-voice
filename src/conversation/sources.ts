import type { AllowedTools } from './allowed-tools.ts';
import type { SessionLanguage } from './language.ts';

/** The sources that Beni reads, in the order of its system message. */
export const SOURCE_NAMES = ['calendar', 'mail', 'chat'] as const;

/** What the brain reads with the tools of a server, such as the presenter's calendar. */
export type SourceName = (typeof SOURCE_NAMES)[number];

/**
 * What Beni knows of a source, declared once: how its server starts, the tools Beni may call on
 * it, and what Beni says as it starts to read it. The name of its server and its tools come from
 * AllowedTools.
 */
export interface Source extends AllowedTools {
  /** Its name for the presenter, such as Twake Calendar, in what the startup says of it. */
  readonly displayName: string;
  /** What starts its server over stdio: the command, with its arguments. */
  readonly command: string;
  readonly args: readonly string[];
  /** The arguments of the same command that open the session its server uses, for a hint. */
  readonly loginArgs: readonly string[];
  /** What Beni says as the brain starts to read the source, before the answer. */
  readonly acknowledgements: Readonly<Record<SessionLanguage, string>>;
}

/** The launcher of Twake's MCP servers, which signs in to Twake with its own sessions. */
const TWAKE_LAUNCHER = 'mcp-twake-ai';

/** The agent for which the launcher keeps beni-voice's own sessions with Twake. */
const TWAKE_AGENT = 'beni-voice';

/** Every source, by name: the presenter's Twake Calendar, Mail and Chat. */
export const SOURCES: Readonly<Record<SourceName, Source>> = {
  calendar: {
    serverName: 'twake-dav',
    displayName: 'Twake Calendar',
    command: TWAKE_LAUNCHER,
    args: ['run', 'dav', '--agent', TWAKE_AGENT],
    loginArgs: ['login'],
    tools: [
      'get_todays_schedule',
      'get_events_in_range',
      'get_next_event',
      'search_events',
      'list_calendars',
    ],
    acknowledgements: { fr: 'Je regarde votre agenda.', en: 'Let me check your calendar.' },
  },
  mail: {
    serverName: 'twake-mail',
    displayName: 'Twake Mail',
    command: TWAKE_LAUNCHER,
    args: ['run', 'mail', '--agent', TWAKE_AGENT],
    loginArgs: ['login'],
    tools: ['search_emails', 'get_email', 'get_thread', 'get_thread_emails', 'list_mailboxes'],
    acknowledgements: { fr: 'Je regarde vos mails.', en: 'Let me check your mail.' },
  },
  chat: {
    serverName: 'twake-chat',
    displayName: 'Twake Chat',
    command: TWAKE_LAUNCHER,
    args: ['run', 'chat', '--agent', TWAKE_AGENT],
    loginArgs: ['login', '--chat', '--agent', TWAKE_AGENT],
    tools: [
      'get_mentions',
      'get_unread',
      'get_messages',
      'get_thread',
      'list_rooms',
      'get_room_info',
    ],
    acknowledgements: { fr: 'Je regarde le chat.', en: 'Let me check the chat.' },
  },
};

/** The declarations of the named sources, in the order of SOURCE_NAMES whatever the order given. */
export function selectSources(names: readonly SourceName[]): Source[] {
  return SOURCE_NAMES.filter((name) => names.includes(name)).map((name) => SOURCES[name]);
}

/** The source whose tools a server runs, or null for a server that no source uses. */
export function findSourceOfServer(serverName: string): SourceName | null {
  return SOURCE_NAMES.find((name) => SOURCES[name].serverName === serverName) ?? null;
}
