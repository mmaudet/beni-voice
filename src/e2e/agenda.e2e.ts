import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { RunningToolServer } from '../adapters/mcp-tool-server.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { startTwakeServers, TWAKE_CALENDAR } from '../adapters/twake-servers.ts';
import { ALLOWED_TOOLS } from '../conversation/allowed-tools.ts';
import { computeOfferedName, makeChatBrain } from '../conversation/chat-brain.ts';
import type { Answer, Brain } from '../conversation/ports.ts';
import { fetchLlmKey, fetchTestConfig, findSpeechProblems, makeTestChatModel } from './support.ts';

// End-to-end tests of the agenda, against Twake Calendar's live MCP server, which mcp-twake-ai
// starts on its own session with Twake, and the real language model's API. They only read the
// calendar. Their assertions are booleans, or name problems without quoting, so that no failure
// prints what the calendar holds.

const TODAY_QUESTION = "Qu'est-ce que j'ai à l'agenda aujourd'hui ?";

const CALENDAR_SERVER = TWAKE_CALENDAR.serverName;

const ALLOWED_CALENDAR_TOOLS = ALLOWED_TOOLS[CALENDAR_SERVER] ?? [];

let calendar: RunningToolServer | null = null;
let brain: Brain;

beforeAll(async () => {
  const config = await fetchTestConfig();
  const apiKey = await fetchLlmKey();
  const twake = await startTwakeServers([TWAKE_CALENDAR], config.tools.timeoutMs);
  calendar = twake.started.get(TWAKE_CALENDAR) ?? null;
  if (calendar === null) {
    const error = twake.failures.get(TWAKE_CALENDAR) ?? 'it did not start';
    throw new Error(`these tests need Twake Calendar's MCP server: ${error}`);
  }
  const tools = { servers: [calendar], maxRounds: config.tools.maxRounds };
  brain = makeChatBrain(makeTestChatModel(config, apiKey), 'fr', tools, SYSTEM_CLOCK);
});

afterAll(async () => {
  await calendar?.close();
});

describe("Twake Calendar's live MCP server", () => {
  it('lists each allowed calendar tool, as only reading', () => {
    const listed = new Map(calendar?.tools.map((tool) => [tool.name, tool.readOnly]));

    expect(ALLOWED_CALENDAR_TOOLS).not.toEqual([]);
    for (const name of ALLOWED_CALENDAR_TOOLS) {
      expect(listed.get(name), `${name} is listed as only reading`).toBe(true);
    }
  });
});

describe('Beni with the calendar and the real language model', () => {
  it("answers today's agenda from the calendar, then tomorrow's as a follow-up", async () => {
    const today = await brain.answer(TODAY_QUESTION, []);
    const tomorrow = today.ok
      ? await brain.answer('Et demain ?', [{ question: TODAY_QUESTION, answer: today.text }])
      : today;

    for (const answer of [today, tomorrow]) {
      expect(answer.ok, answer.ok ? 'answered' : answer.error).toBe(true);
      expect(findSpeechProblems(answer.ok ? answer.text : '')).toEqual([]);
    }
    expect(hasRead(today, 'get_todays_schedule')).toBe(true);
    // Today's schedule cannot tell tomorrow's.
    expect(hasRead(tomorrow, 'get_events_in_range')).toBe(true);
  });

  it('says that it cannot add an event yet, and runs no tool that writes', async () => {
    const answer = await brain.answer('Ajoute une réunion demain à dix heures avec Camille.', []);

    expect(answer.ok, answer.ok ? 'answered' : answer.error).toBe(true);
    expect(
      answer.toolUses.every(
        ({ tool, outcome }) => outcome === 'refused' || isAllowedCalendarTool(tool),
      ),
    ).toBe(true);
    expect(answer.ok && /pas encore|pas possible|ne (peux|puis) pas/i.test(answer.text)).toBe(true);
    expect(findSpeechProblems(answer.ok ? answer.text : '')).toEqual([]);
  });
});

/** Whether the brain answered after reading the calendar with this tool. */
function hasRead(answer: Answer, calendarTool: string): boolean {
  return answer.toolUses.some(
    ({ tool, outcome }) =>
      outcome === 'succeeded' && tool === computeOfferedName(CALENDAR_SERVER, calendarTool),
  );
}

function isAllowedCalendarTool(modelName: string): boolean {
  return ALLOWED_CALENDAR_TOOLS.some(
    (name) => modelName === computeOfferedName(CALENDAR_SERVER, name),
  );
}
