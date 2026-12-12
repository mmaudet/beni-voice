/**
 * The tools Beni may call, by server. Beni only reads the presenter's data: a tool is offered to
 * the model only when it is listed here and its server says that it only reads.
 */
export const ALLOWED_TOOLS: Readonly<Record<string, readonly string[]>> = {
  'twake-dav': [
    'get_todays_schedule',
    'get_events_in_range',
    'get_next_event',
    'search_events',
    'list_calendars',
  ],
  'twake-mail': ['search_emails', 'get_email', 'get_thread', 'get_thread_emails', 'list_mailboxes'],
  'twake-chat': [
    'get_mentions',
    'get_unread',
    'get_messages',
    'get_thread',
    'list_rooms',
    'get_room_info',
  ],
};
