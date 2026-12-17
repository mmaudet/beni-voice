import { rmSync } from 'node:fs';
import { expect, type TestContext } from 'vitest';

import { describeHowToAddKey } from '../adapters/keychain.ts';
import type { RunningToolServer } from '../adapters/mcp-tool-server.ts';
import { makeSayVoice } from '../adapters/say-voice.ts';
import { startSourceServers } from '../adapters/source-servers.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { type Config, makeBrainSettings, makeConversationSettings } from '../config.ts';
import { makeChatBrain } from '../conversation/chat-brain.ts';
import type { ToolResult, ToolServer, TurnEvent } from '../conversation/ports.ts';
import { findActiveSources, type Source } from '../conversation/sources.ts';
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

// What the end-to-end tests share of a source of beni-voice's own, whose server asks a service on
// the network: the tests of the weather, which needs no key, and of the web, whose key is in the
// Keychain. The questions go to the conversation as text, so that the tests check the real language
// model and the source, not the transcription.

/** What the tests of a source need: its server, running, and the language model's key. */
export interface OwnSourceSetup {
  readonly ok: true;
  readonly config: Config;
  readonly apiKey: string;
  readonly server: RunningToolServer;
}

/** Why the tests of a source cannot run, as the notice that tells the presenter. */
export interface OwnSourceSkip {
  readonly ok: false;
  readonly notice: string;
}

/**
 * Starts the server of a source, with its key from the Keychain if it has one, for a session in
 * French. Without the key, the tests are skipped, before the language model's key is read, so that
 * they need no other key to be skipped. The notice that says so, which is also written to stderr,
 * gives the command that adds it. A server that does not start otherwise is an error. A source
 * with no key, such as the weather, is never skipped.
 */
export async function prepareOwnSource(source: Source): Promise<OwnSourceSetup | OwnSourceSkip> {
  const config = await fetchTestConfig();
  const started = await startSourceServers([source], {
    callTimeoutMs: config.tools.timeoutMs,
    language: 'fr',
    fetchKey: fetchTestSecret,
  });
  const failure = started.failures.get(source);
  if (failure?.kind === 'key') {
    const notice =
      `These tests are skipped, as ${source.displayName}'s key could not be read from the ` +
      `Keychain: ${ensureFullStop(normalizeToOneLine(failure.reason))} ` +
      describeHowToAddKey(failure.item);
    process.stderr.write(`${notice}\n`);
    return { ok: false, notice };
  }
  const server = started.started.get(source);
  if (server === undefined) {
    throw new Error(
      `these tests need the ${source.displayName} server: ${failure?.reason ?? 'it did not start'}`,
    );
  }
  try {
    return { ok: true, config, apiKey: await fetchLlmKey(), server };
  } catch (error: unknown) {
    await server.close();
    throw error;
  }
}

/** What the tests need, or their skip, which carries the notice that says why. */
export function requireOwnSource(
  prepared: OwnSourceSetup | OwnSourceSkip,
  { skip }: TestContext,
): OwnSourceSetup {
  if (!prepared.ok) {
    return skip(prepared.notice);
  }
  return prepared;
}

/** Stops the server that the tests started, if they did. */
export async function closeOwnSource(prepared: OwnSourceSetup | OwnSourceSkip): Promise<void> {
  if (prepared.ok) {
    await prepared.server.close();
  }
}

/** What Beni did with one question: what it said, and how the model called the source's tools. */
export interface OwnSourceTurn {
  /** The phrases that Beni said as the model started to read, in order. */
  readonly acknowledgements: readonly string[];
  /** The answers that Beni said. */
  readonly answers: readonly string[];
  /** The problems that the terminal showed. */
  readonly problems: readonly TurnEvent[];
  /** The arguments of each call that the model made to the source's tools. */
  readonly calls: readonly Readonly<Record<string, unknown>>[];
  /** What each of these calls returned to the model, in the same order. */
  readonly results: readonly ToolResult[];
}

/**
 * Asks Beni a question, with only this source to read, in a French session, and says it with `say`
 * to a speaker that plays nothing.
 */
export async function fetchOwnSourceTurn(
  { config, apiKey, server }: OwnSourceSetup,
  question: string,
): Promise<OwnSourceTurn> {
  const session = new AbortController();
  const tempDir = makeTestTempDir();
  try {
    const calls: Readonly<Record<string, unknown>>[] = [];
    const results: ToolResult[] = [];
    const recordedServer: ToolServer = {
      name: server.name,
      tools: server.tools,
      callTool: async (tool, args, options) => {
        calls.push(args);
        const result = await server.callTool(tool, args, options);
        results.push(result);
        return result;
      },
    };
    const { conversation, shown } = makeTextConversation({
      text: question,
      brain: makeChatBrain(
        makeTestChatModel(config, apiKey),
        makeBrainSettings(config, 'fr'),
        // Only this source is read, so there is no inbox to give the model.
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
      results,
    };
  } finally {
    session.abort();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Beni said the phrase of the source, called its tools, and answered in one to three sentences,
 * with no problem.
 */
export function expectToHaveAnswered(turn: OwnSourceTurn, acknowledgement: string): void {
  expect(turn.problems).toEqual([]);
  expect(turn.acknowledgements).toEqual([acknowledgement]);
  expect(turn.answers).toHaveLength(1);
  const [answer = ''] = turn.answers;
  expect(findSpeechProblems(answer)).toEqual([]);
  expect(computeTextLength(answer).sentences).toBeGreaterThanOrEqual(1);
  expect(turn.calls).not.toEqual([]);
}
