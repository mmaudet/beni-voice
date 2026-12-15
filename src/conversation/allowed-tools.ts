import type { ToolDescription, ToolServer } from './ports.ts';

/**
 * The tools that Beni may call on a server. Beni only reads the presenter's data: a tool is offered
 * to the model only when it is allowed here and its server says that it only reads. Each source
 * declares its own.
 */
export interface AllowedTools {
  /** The name of the server, such as twake-chat. */
  readonly serverName: string;
  readonly tools: readonly string[];
}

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
  allowedTools: readonly AllowedTools[],
  servers: readonly ToolServer[],
): UnavailableTool[] {
  return servers.flatMap((server) => {
    const allowed = allowedTools.find(({ serverName }) => serverName === server.name);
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
