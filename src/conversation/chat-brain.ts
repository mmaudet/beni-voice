import { isRecord } from '../json.ts';
import { hasWords } from '../text.ts';
import { isOffered } from './allowed-tools.ts';
import { computeContextLine } from './context-line.ts';
import { computeDurationMs } from './durations.ts';
import type { SessionLanguage } from './language.ts';
import { computePersona } from './persona.ts';
import type {
  Answer,
  Brain,
  ChatMessage,
  ChatModel,
  ChatTool,
  Clock,
  ModelCall,
  ToolCall,
  ToolCallOptions,
  ToolDescription,
  ToolServer,
  ToolUse,
  Warmth,
} from './ports.ts';
import { findActiveSources, findSourceOfServer, SOURCES, type SourceName } from './sources.ts';
import { computeSpokenAnswer } from './spoken-answer.ts';

/**
 * The name of the tool that the brain keeps warm: Twake Chat's get_mentions answers slowly while
 * the agent's shared chat server is cold, and a cheaper call, such as list_rooms, leaves it cold.
 */
const WARMED_TOOL_NAME = computeOfferedName(SOURCES.chat.serverName, 'get_mentions');

/** The coldest call measured took 10.4 s, more than the model's calls get. */
const KEEP_WARM_TIMEOUT_MS = 15_000;

/** What the brain takes of the config: the session's language, and where the presenter is. */
export interface BrainSettings {
  readonly language: SessionLanguage;
  /** The presenter's default city, such as Paris. */
  readonly place: string;
}

/**
 * The servers whose tools the model may call, how many rounds of calls a turn may take, and what
 * the startup found by calling them.
 */
export interface BrainTools {
  readonly servers: readonly ToolServer[];
  readonly maxRounds: number;
  /** The id of the mail's inbox, for the mail's line; null when the startup found none. */
  readonly inboxId: string | null;
}

/** An allowed tool, with the server that runs it and the source whose data it reads. */
interface OfferedTool {
  readonly server: ToolServer;
  readonly tool: ToolDescription;
  readonly source: SourceName;
}

/**
 * What became of a call: the model reads back its result, or why it was not run. A failed call
 * ends the turn instead, as the model would answer without the data it asked for.
 */
type CallReport =
  | { readonly outcome: 'succeeded' | 'refused'; readonly content: string }
  | { readonly outcome: 'failed'; readonly error: string };

/** What the brain does with a call: run it, with its arguments, or refuse it, with a report. */
type CallPlan =
  | {
      readonly runs: true;
      readonly target: OfferedTool;
      readonly args: Readonly<Record<string, unknown>>;
    }
  | { readonly runs: false; readonly report: CallReport };

/**
 * A brain that answers with a chat model, in Beni's persona and the session's language. The
 * persona tells the model of the sources whose servers the brain is given, and of those only, and
 * a line above it tells the date, the time and the default city, as the clock shows them with each
 * question. The model may call the allowed tools for a few rounds, as often as each source allows
 * for a question; then it must answer with what it has read. When Twake Chat's get_mentions is
 * offered, the brain keeps it warm.
 */
export function makeChatBrain(
  model: ChatModel,
  settings: BrainSettings,
  tools: BrainTools,
  clock: Clock,
): Brain {
  const { language, place } = settings;
  const persona = computePersona(language, findActiveSources(tools.servers), {
    inboxId: tools.inboxId,
  });
  const offered = findOfferedTools(tools.servers);
  const chatTools = [...offered].map(([name, { tool }]): ChatTool => ({
    name,
    description: tool.description,
    parameters: tool.inputSchema,
  }));
  const warmedTool = offered.get(WARMED_TOOL_NAME);
  return {
    ...(warmedTool === undefined ? {} : { keepWarm: () => keepToolWarm(warmedTool) }),
    answer: async (question, history, options = {}): Promise<Answer> => {
      // The date and the time move on from one question to the next, so the line that tells them
      // is read from the clock at each one, while the persona below it stays the same.
      const system: ChatMessage = {
        role: 'system',
        content: `${computeContextLine(language, clock.wallTime(), place)}\n${persona}`,
      };
      // The history keeps the answers only: what the tools read stays in its own turn.
      const messages: ChatMessage[] = [
        system,
        ...history.flatMap(({ question: asked, answer }): ChatMessage[] => [
          { role: 'user', content: asked },
          { role: 'assistant', content: answer, toolCalls: [] },
        ]),
        { role: 'user', content: question },
      ];
      const toolUses: ToolUse[] = [];
      const modelCalls: ModelCall[] = [];
      const fail = (error: string): Answer => ({ ok: false, error, toolUses, modelCalls });
      let hasRead = false;
      const callsRun = new Map<SourceName, number>();
      for (let round = 1; ; round += 1) {
        const mayCallTools = round <= tools.maxRounds;
        // Without reasoning, the model often answers a question about Twake from memory instead of
        // reading Twake; once it has read what it asked for, it answers as well without any.
        const reasoningEffort = round === 1 ? 'low' : 'none';
        const askedAt = clock.now();
        // A copy, as the next rounds add to the messages.
        const reply = await model.complete(
          [...messages],
          mayCallTools ? chatTools : [],
          reasoningEffort,
          options.signal,
        );
        modelCalls.push({ durationMs: computeDurationMs(askedAt, clock.now()) });
        if (!reply.ok) {
          return fail(reply.error);
        }
        if (reply.toolCalls.length === 0) {
          const spoken = computeSpokenAnswer(reply.text);
          return hasWords(spoken.text)
            ? { ok: true, text: spoken.text, leftOut: spoken.leftOut, toolUses, modelCalls }
            : fail('the model answered without words');
        }
        if (!mayCallTools) {
          return fail('the model called a tool after its last round of tool calls');
        }
        messages.push({ role: 'assistant', content: reply.text, toolCalls: reply.toolCalls });
        for (const call of reply.toolCalls) {
          // A call already sent runs to its end, but none follows once the answer is cancelled.
          if (options.signal?.aborted === true) {
            return fail('the answer was cancelled');
          }
          const plan = computeCallPlan(offered, call, callsRun);
          if (plan.runs) {
            const { source } = plan.target;
            callsRun.set(source, (callsRun.get(source) ?? 0) + 1);
            if (!hasRead) {
              hasRead = true;
              options.onFirstRead?.(source);
            }
          }
          const started = clock.now();
          const report = plan.runs ? await runCall(plan.target, plan.args) : plan.report;
          toolUses.push({
            tool: call.name,
            durationMs: computeDurationMs(started, clock.now()),
            outcome: report.outcome,
          });
          if (report.outcome === 'failed') {
            return fail(report.error);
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
    servers.flatMap((server) => {
      const source = findSourceOfServer(server.name);
      if (source === null) {
        return [];
      }
      return server.tools
        .filter((tool) => isOffered(SOURCES[source], tool))
        .map((tool): [string, OfferedTool] => [
          computeOfferedName(server.name, tool.name),
          { server, tool, source },
        ]);
    }),
  );
}

/** The name the model calls a tool by, which tells its server: twake-dav__get_next_event. */
export function computeOfferedName(serverName: string, toolName: string): string {
  return `${serverName}__${toolName}`;
}

/**
 * A call of the model runs only when it is of a tool offered to it, with arguments that parse, and
 * when its source has not been called as often as it allows for the question: callsRun counts the
 * calls that the turn has run, by source.
 */
function computeCallPlan(
  offered: ReadonlyMap<string, OfferedTool>,
  call: ToolCall,
  callsRun: ReadonlyMap<SourceName, number>,
): CallPlan {
  const target = offered.get(call.name);
  if (target === undefined) {
    return makeRefusal(`${call.name} is not one of the tools offered to you`);
  }
  const args = parseArguments(call.arguments);
  if (args === null) {
    return makeRefusal(`the arguments of ${call.name} are not a JSON object`);
  }
  const { displayName, maxCallsPerTurn } = SOURCES[target.source];
  if (maxCallsPerTurn !== undefined && (callsRun.get(target.source) ?? 0) >= maxCallsPerTurn) {
    const times = maxCallsPerTurn === 1 ? 'once' : `${String(maxCallsPerTurn)} times`;
    return makeRefusal(
      `${displayName} was already called ${times} for this question, the most that is allowed for it`,
      'Answer from what it gave, or say that nothing was found.',
    );
  }
  return { runs: true, target, args };
}

/** A call that is not run, with the reason the model reads back, and what it should do instead. */
function makeRefusal(reason: string, instead = ''): CallPlan {
  return {
    runs: false,
    report: {
      outcome: 'refused',
      content: `Error: ${reason}, so it was not run.${instead === '' ? '' : ` ${instead}`}`,
    },
  };
}

/** Runs an offered tool, and returns its result as text. */
async function runCall(
  target: OfferedTool,
  args: Readonly<Record<string, unknown>>,
  options?: ToolCallOptions,
): Promise<CallReport> {
  const result = await target.server.callTool(target.tool.name, args, options);
  return result.ok
    ? { outcome: 'succeeded', content: result.content }
    : { outcome: 'failed', error: `${target.server.name} ${target.tool.name}: ${result.error}` };
}

/** Runs an offered tool with no arguments, as the model may, and drops what it read. */
async function keepToolWarm(target: OfferedTool): Promise<Warmth> {
  const report = await runCall(target, {}, { timeoutMs: KEEP_WARM_TIMEOUT_MS });
  return report.outcome === 'failed' ? { ok: false, error: report.error } : { ok: true };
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
