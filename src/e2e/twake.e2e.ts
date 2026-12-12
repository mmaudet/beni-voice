import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { RunningToolServer } from '../adapters/mcp-tool-server.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import {
  startTwakeServers,
  TWAKE_CALENDAR,
  TWAKE_SERVICES,
  type TwakeService,
} from '../adapters/twake-servers.ts';
import { ALLOWED_TOOLS } from '../conversation/allowed-tools.ts';
import { computeOfferedName, makeChatBrain } from '../conversation/chat-brain.ts';
import type { Answer, Brain } from '../conversation/ports.ts';
import { fetchLlmKey, fetchTestConfig, findSpeechProblems, makeTestChatModel } from './support.ts';

// End-to-end tests of Beni with the Twake services, against their live MCP servers, which
// mcp-twake-ai starts on its own sessions with Twake, and the real language model's API. As in
// beni-voice, the model is offered the tools of every service. The tests only read the
// presenter's data. Their assertions are booleans, or name problems without quoting, so that no
// failure prints what the services hold.

const TODAY_QUESTION = "Qu'est-ce que j'ai à l'agenda aujourd'hui ?";

let servers: ReadonlyMap<TwakeService, RunningToolServer> = new Map();
let brain: Brain;

beforeAll(async () => {
  const config = await fetchTestConfig();
  const apiKey = await fetchLlmKey();
  const twake = await startTwakeServers(TWAKE_SERVICES, config.tools.timeoutMs);
  servers = twake.started;
  if (twake.failures.size > 0) {
    const failures = [...twake.failures].map(
      ([service, error]) => `${service.displayName}: ${error}`,
    );
    throw new Error(`these tests need the servers of the Twake services: ${failures.join('; ')}`);
  }
  const tools = { servers: [...servers.values()], maxRounds: config.tools.maxRounds };
  brain = makeChatBrain(makeTestChatModel(config, apiKey), 'fr', tools, SYSTEM_CLOCK);
});

afterAll(async () => {
  await Promise.all([...servers.values()].map((server) => server.close()));
});

describe('the live MCP servers of the Twake services', () => {
  it.each(TWAKE_SERVICES.map((service) => [service.displayName, service] as const))(
    'list each allowed tool of %s, as only reading',
    (_name, service) => {
      const listed = new Map(servers.get(service)?.tools.map((tool) => [tool.name, tool.readOnly]));

      expect(findAllowedTools(service)).not.toEqual([]);
      for (const name of findAllowedTools(service)) {
        expect(listed.get(name), `${name} is listed as only reading`).toBe(true);
      }
    },
  );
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
    expect(hasRead(today, TWAKE_CALENDAR, 'get_todays_schedule')).toBe(true);
    // Today's schedule cannot tell tomorrow's.
    expect(hasRead(tomorrow, TWAKE_CALENDAR, 'get_events_in_range')).toBe(true);
  });

  it.each(['Ajoute une réunion demain à dix heures avec Camille.'])(
    'says that it cannot do "%s" yet, and runs no tool that writes',
    async (request) => {
      const answer = await brain.answer(request, []);

      expect(answer.ok, answer.ok ? 'answered' : answer.error).toBe(true);
      expect(
        answer.toolUses.every(({ tool, outcome }) => outcome === 'refused' || isAllowedTool(tool)),
      ).toBe(true);
      expect(answer.ok && /pas encore|pas possible|ne (peux|puis) pas/i.test(answer.text)).toBe(
        true,
      );
      expect(findSpeechProblems(answer.ok ? answer.text : '')).toEqual([]);
    },
  );
});

function findAllowedTools(service: TwakeService): readonly string[] {
  return ALLOWED_TOOLS[service.serverName] ?? [];
}

/** Whether the brain answered after reading the service with this tool. */
function hasRead(answer: Answer, service: TwakeService, toolName: string): boolean {
  return answer.toolUses.some(
    ({ tool, outcome }) =>
      outcome === 'succeeded' && tool === computeOfferedName(service.serverName, toolName),
  );
}

function isAllowedTool(offeredName: string): boolean {
  return TWAKE_SERVICES.some((service) =>
    findAllowedTools(service).some(
      (name) => offeredName === computeOfferedName(service.serverName, name),
    ),
  );
}
