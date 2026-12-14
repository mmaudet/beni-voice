import { isRecord } from '../json.ts';
import { hasWords } from '../text.ts';
import { ALLOWED_TOOLS } from './allowed-tools.ts';
import { computeDurationMs } from './durations.ts';
import type { SessionLanguage } from './language.ts';
import { PERSONAS } from './persona.ts';
import type {
  Answer,
  Brain,
  ChatMessage,
  ChatModel,
  ChatTool,
  Clock,
  ToolCall,
  ToolDescription,
  ToolServer,
  ToolUse,
} from './ports.ts';
import { computeSpokenAnswer } from './spoken-answer.ts';

/** The servers whose tools the model may call, and how many rounds of calls a turn may take. */
export interface BrainTools {
  readonly servers: readonly ToolServer[];
  readonly maxRounds: number;
}

/** An allowed tool, with the server that runs it. */
interface OfferedTool {
  readonly server: ToolServer;
  readonly tool: ToolDescription;
}

/**
 * What became of a call: the model reads back its result, or why it was not run. A failed call
 * ends the turn instead, as the model would answer without the data it asked for.
 */
type CallReport =
  | { readonly outcome: 'succeeded' | 'refused'; readonly content: string }
  | { readonly outcome: 'failed'; readonly error: string };

/**
 * A brain that answers with a chat model, in Beni's persona and the session's language. The model
 * may call the allowed tools for a few rounds; then it must answer with what it has read.
 */
export function makeChatBrain(
  model: ChatModel,
  language: SessionLanguage,
  tools: BrainTools,
  clock: Clock,
): Brain {
  const persona: ChatMessage = { role: 'system', content: PERSONAS[language] };
  const offered = findOfferedTools(tools.servers);
  const chatTools = [...offered].map(([name, { tool }]): ChatTool => ({
    name,
    description: tool.description,
    parameters: tool.inputSchema,
  }));
  return {
    answer: async (question, history): Promise<Answer> => {
      // The history keeps the answers only: what the tools read stays in its own turn.
      const messages: ChatMessage[] = [
        persona,
        ...history.flatMap(({ question: asked, answer }): ChatMessage[] => [
          { role: 'user', content: asked },
          { role: 'assistant', content: answer, toolCalls: [] },
        ]),
        { role: 'user', content: question },
      ];
      const toolUses: ToolUse[] = [];
      for (let round = 1; ; round += 1) {
        const mayCallTools = round <= tools.maxRounds;
        // Without reasoning, the model often answers a question about Twake from memory instead of
        // reading Twake; once it has read what it asked for, it answers as well without any.
        const reasoningEffort = round === 1 ? 'low' : 'none';
        // A copy, as the next rounds add to the messages.
        const reply = await model.complete(
          [...messages],
          mayCallTools ? chatTools : [],
          reasoningEffort,
        );
        if (!reply.ok) {
          return { ok: false, error: reply.error, toolUses };
        }
        if (reply.toolCalls.length === 0) {
          const spoken = computeSpokenAnswer(reply.text);
          return hasWords(spoken.text)
            ? { ok: true, text: spoken.text, leftOut: spoken.leftOut, toolUses }
            : { ok: false, error: 'the model answered without words', toolUses };
        }
        if (!mayCallTools) {
          return {
            ok: false,
            error: 'the model called a tool after its last round of tool calls',
            toolUses,
          };
        }
        messages.push({ role: 'assistant', content: reply.text, toolCalls: reply.toolCalls });
        for (const call of reply.toolCalls) {
          const started = clock.now();
          const report = await runCall(offered, call);
          toolUses.push({
            tool: call.name,
            durationMs: computeDurationMs(started, clock.now()),
            outcome: report.outcome,
          });
          if (report.outcome === 'failed') {
            return { ok: false, error: report.error, toolUses };
          }
          messages.push({ role: 'tool', toolCallId: call.id, content: report.content });
        }
      }
    },
  };
}

/** The allowed tools that their server says only read, by the name the model calls them. */
function findOfferedTools(servers: readonly ToolServer[]): ReadonlyMap<string, OfferedTool> {
  return new Map(
    servers.flatMap((server) =>
      server.tools
        .filter((tool) => tool.readOnly && (ALLOWED_TOOLS[server.name] ?? []).includes(tool.name))
        .map((tool): [string, OfferedTool] => [
          computeOfferedName(server.name, tool.name),
          { server, tool },
        ]),
    ),
  );
}

/** The name the model calls a tool by, which tells its server: twake-dav__get_next_event. */
export function computeOfferedName(serverName: string, toolName: string): string {
  return `${serverName}__${toolName}`;
}

/** Runs a call of the model, but only of a tool offered to it, with arguments that parse. */
async function runCall(
  offered: ReadonlyMap<string, OfferedTool>,
  call: ToolCall,
): Promise<CallReport> {
  const target = offered.get(call.name);
  if (target === undefined) {
    return {
      outcome: 'refused',
      content: `Error: ${call.name} is not one of the tools offered to you, so it was not run.`,
    };
  }
  const args = parseArguments(call.arguments);
  if (args === null) {
    return {
      outcome: 'refused',
      content: `Error: the arguments of ${call.name} are not a JSON object, so it was not run.`,
    };
  }
  const result = await target.server.callTool(target.tool.name, args);
  return result.ok
    ? { outcome: 'succeeded', content: result.content }
    : { outcome: 'failed', error: `${target.server.name} ${target.tool.name}: ${result.error}` };
}

/** The arguments of a call, or null when they are not a JSON object; none at all means {}. */
function parseArguments(text: string): Readonly<Record<string, unknown>> | null {
  try {
    const value: unknown = JSON.parse(text === '' ? '{}' : text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}
