import type { ToolDescription, ToolServer } from './ports.ts';
import type { SourceName } from './sources.ts';

/** The tools that Beni may call on a server, and the source whose data they read. */
export interface AllowedTools {
  readonly source: SourceName;
  readonly tools: readonly string[];
}

/**
 * The tools Beni may call, by server. Beni only reads the presenter's data: a tool is offered to
 * the model only when it is listed here and its server says that it only reads.
 */
export const ALLOWED_TOOLS: Readonly<Record<string, AllowedTools>> = {
  'twake-dav': {
    source: 'calendar',
    tools: [
      'get_todays_schedule',
      'get_events_in_range',
      'get_next_event',
      'search_events',
      'list_calendars',
    ],
  },
  'twake-mail': {
    source: 'mail',
    tools: ['search_emails', 'get_email', 'get_thread', 'get_thread_emails', 'list_mailboxes'],
  },
  'twake-chat': {
    source: 'chat',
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

/**
 * Why Beni does not offer an allowed tool to the model: its server does not list it, or lists it
 * without saying that it only reads, so that it may write.
 */
export type UnavailableReason = 'missing' | 'may write';

/** An allowed tool that Beni does not offer to the model. */
export interface UnavailableTool {
  /** The name of its server, such as twake-chat. */
  readonly server: string;
  /** Its name on that server, such as get_mentions. */
  readonly tool: string;
  readonly reason: UnavailableReason;
}

/**
 * Whether Beni offers the model a tool that its server lists: the tool is allowed on that server,
 * and the server says that it only reads.
 */
export function isOffered(allowed: AllowedTools, tool: ToolDescription): boolean {
  return tool.readOnly && allowed.tools.includes(tool.name);
}

/**
 * The allowed tools that the servers do not offer to the model: server by server, in the order of
 * the servers, and tool by tool, in the order in which the tools are allowed. A server that has no
 * allowed tools has none.
 */
export function findUnavailableTools(
  allowedByServer: Readonly<Record<string, AllowedTools>>,
  servers: readonly ToolServer[],
): UnavailableTool[] {
  return servers.flatMap((server) => {
    const allowed = allowedByServer[server.name];
    if (allowed === undefined) {
      return [];
    }
    return allowed.tools.flatMap((name): UnavailableTool[] => {
      const listed = server.tools.find((tool) => tool.name === name);
      if (listed === undefined) {
        return [{ server: server.name, tool: name, reason: 'missing' }];
      }
      return isOffered(allowed, listed)
        ? []
        : [{ server: server.name, tool: name, reason: 'may write' }];
    });
  });
}
