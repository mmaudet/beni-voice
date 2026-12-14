import type { ReadService } from './ports.ts';

/** The tools that Beni may call on a server, and the Twake service whose data they read. */
export interface AllowedTools {
  readonly service: ReadService;
  readonly tools: readonly string[];
}

/**
 * The tools Beni may call, by server. Beni only reads the presenter's data: a tool is offered to
 * the model only when it is listed here and its server says that it only reads.
 */
export const ALLOWED_TOOLS: Readonly<Record<string, AllowedTools>> = {
  'twake-dav': {
    service: 'calendar',
    tools: [
      'get_todays_schedule',
      'get_events_in_range',
      'get_next_event',
      'search_events',
      'list_calendars',
    ],
  },
  'twake-mail': {
    service: 'mail',
    tools: ['search_emails', 'get_email', 'get_thread', 'get_thread_emails', 'list_mailboxes'],
  },
  'twake-chat': {
    service: 'chat',
    tools: [
      'get_mentions',
      'get_unread',
      'get_messages',
      'get_thread',
      'list_rooms',
      'get_room_info',
    ],
  },
};
