import { rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';

import { describeHowToAddKey } from '../adapters/keychain.ts';
import type { RunningToolServer } from '../adapters/mcp-tool-server.ts';
import { makeSayVoice } from '../adapters/say-voice.ts';
import { startSourceServers } from '../adapters/source-servers.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { type Config, makeBrainSettings, makeConversationSettings } from '../config.ts';
import { makeChatBrain } from '../conversation/chat-brain.ts';
import type { ToolServer, TurnEvent } from '../conversation/ports.ts';
import { findActiveSources, SOURCES } from '../conversation/sources.ts';
import { computeTextLength } from '../conversation/spoken-answer.ts';
import { ensureFullStop, normalizeToOneLine } from '../text.ts';
import {
  fetchLlmKey,
  fetchTestConfig,
  fetchTestSecret,
  findSpeechProblems,
  makeTestChatModel,
  makeTestTempDir,
  makeTextConversation,
  SILENT_SPEAKER,
  textsOf,
} from './support.ts';

// End-to-end tests of Beni with the weather, against the MCP server of beni-voice's own, which
// reads Open-Meteo's commercial API with the key in the Keychain, and the real language model's
// API. The questions go to the conversation as text, so that the tests check the model and the
// weather, not the transcription. They are the only tests that ask the real Open-Meteo, so the
// first run with the key is also what checks its hosts. Without the key they are skipped, and the
// notice that says so gives the command that adds it.

/** What the tests need when Open-Meteo's key is in the Keychain. */
interface WeatherSetup {
  readonly ok: true;
  readonly config: Config;
  readonly apiKey: string;
  readonly server: RunningToolServer;
}

/** Why the tests cannot run, as the notice that tells the presenter. */
interface WeatherSkip {
  readonly ok: false;
  readonly notice: string;
}

let prepared: WeatherSetup | WeatherSkip = {
  ok: false,
  notice: 'the weather tests did not start',
};

beforeAll(async () => {
  const config = await fetchTestConfig();
  const apiKey = await fetchLlmKey();
  const started = await startSourceServers([SOURCES.weather], {
    callTimeoutMs: config.tools.timeoutMs,
    language: 'fr',
    fetchKey: fetchTestSecret,
  });
  const failure = started.failures.get(SOURCES.weather);
  if (failure?.kind === 'key') {
    const notice =
      "These tests are skipped, as Open-Meteo's key could not be read from the Keychain: " +
      `${ensureFullStop(normalizeToOneLine(failure.reason))} ${describeHowToAddKey(failure.item)}`;
    process.stderr.write(`${notice}\n`);
    prepared = { ok: false, notice };
    return;
  }
  const server = started.started.get(SOURCES.weather);
  if (server === undefined) {
    throw new Error(
      `these tests need the weather server: ${failure?.reason ?? 'it did not start'}`,
    );
  }
  prepared = { ok: true, config, apiKey, server };
});

afterAll(async () => {
  if (prepared.ok) {
    await prepared.server.close();
  }
});

describe('Beni with the weather and the real language model', () => {
  it("answers today's weather for the default city, after saying that it checks the weather", async (context) => {
    const setup = requireSetup(context);

    const turn = await fetchWeatherTurn(setup, 'Quel temps fait-il ?');

    expectToHaveAnswered(turn);
    expect(isNamed(turn.calls[0]?.place, setup.config.place)).toBe(true);
  });

  it("answers tomorrow's weather for another city, after saying that it checks the weather", async (context) => {
    const setup = requireSetup(context);
    const city = setup.config.place === 'Lyon' ? 'Marseille' : 'Lyon';

    const turn = await fetchWeatherTurn(setup, `Quel temps fera-t-il demain à ${city} ?`);

    expectToHaveAnswered(turn);
    expect(isNamed(turn.calls[0]?.place, city)).toBe(true);
    // The days count from today, so that tomorrow's weather takes two of them.
    const days = turn.calls[0]?.days;
    expect(typeof days === 'number' && days >= 2).toBe(true);
  });
});

/** What the tests need, or their skip, which carries the notice that says why. */
function requireSetup({ skip }: TestContext): WeatherSetup {
  if (!prepared.ok) {
    return skip(prepared.notice);
  }
  return prepared;
}

/** What Beni did with one question: what it said, and how the model called the weather's tool. */
interface WeatherTurn {
  /** The phrases that Beni said as the model started to read, in order. */
  readonly acknowledgements: readonly string[];
  /** The answers that Beni said. */
  readonly answers: readonly string[];
  /** The problems that the terminal showed. */
  readonly problems: readonly TurnEvent[];
  /** The arguments of each call that the model made to the weather's tool. */
  readonly calls: readonly Readonly<Record<string, unknown>>[];
}

/**
 * Asks Beni a question, with only the weather to read, in a French session, and says it with `say`
 * to a speaker that plays nothing.
 */
async function fetchWeatherTurn(
  { config, apiKey, server }: WeatherSetup,
  question: string,
): Promise<WeatherTurn> {
  const session = new AbortController();
  const tempDir = makeTestTempDir();
  try {
    const calls: Readonly<Record<string, unknown>>[] = [];
    const recordedServer: ToolServer = {
      name: server.name,
      tools: server.tools,
      callTool: (tool, args, options) => {
        calls.push(args);
        return server.callTool(tool, args, options);
      },
    };
    const { conversation, shown } = makeTextConversation({
      text: question,
      brain: makeChatBrain(
        makeTestChatModel(config, apiKey),
        makeBrainSettings(config, 'fr'),
        // Only the weather is read, so there is no inbox to give the model.
        { servers: [recordedServer], maxRounds: config.tools.maxRounds, inboxId: null },
        SYSTEM_CLOCK,
      ),
      voices: [makeSayVoice({ voices: config.voices.say, tempDir, signal: session.signal })],
      speaker: SILENT_SPEAKER,
      settings: makeConversationSettings(config, 'fr', findActiveSources([recordedServer])),
    });
    await conversation.renderAcknowledgements();
    await conversation.pushToTalk();
    await conversation.pushToTalk();
    return {
      acknowledgements: textsOf(shown, 'acknowledgement'),
      answers: textsOf(shown, 'answer'),
      problems: shown.filter((event) => event.type === 'problem'),
      calls,
    };
  } finally {
    session.abort();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Beni said the weather's phrase, read the weather, and answered in one to three sentences. */
function expectToHaveAnswered(turn: WeatherTurn): void {
  expect(turn.problems).toEqual([]);
  expect(turn.acknowledgements).toEqual(['Je regarde la météo.']);
  expect(turn.answers).toHaveLength(1);
  const [answer = ''] = turn.answers;
  expect(findSpeechProblems(answer)).toEqual([]);
  expect(computeTextLength(answer).sentences).toBeGreaterThanOrEqual(1);
  expect(turn.calls).not.toEqual([]);
}

/** Whether the model named the place, as a name that holds it, such as "Lyon, France". */
function isNamed(place: unknown, name: string): boolean {
  return typeof place === 'string' && place.toLowerCase().includes(name.toLowerCase());
}
