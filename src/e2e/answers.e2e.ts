import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import { fetchKeychainSecret, LLM_API_KEY_ITEM } from '../adapters/keychain.ts';
import { makeOpenAiChatModel, type OpenAiChatModel } from '../adapters/openai-chat-model.ts';
import { makeSayVoice } from '../adapters/say-voice.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import type { Config } from '../config.ts';
import { type BrainTools, makeChatBrain } from '../conversation/chat-brain.ts';
import { Conversation } from '../conversation/conversation.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type { TurnEvent } from '../conversation/ports.ts';
import {
  BeniVoiceProcess,
  fetchSaidQuestion,
  fetchTestConfig,
  makeCapturedLogs,
  makeReplayRecorder,
  makeTestTempDir,
  textsOf,
} from './support.ts';

// End-to-end tests of Beni's answers, against the real language model's API with the key in the
// Keychain, the real transcription service and say. Nothing is played.

/** Well above beni-voice's own: these tests check what the model answers, not how fast. */
const ANSWER_TIMEOUT_MS = 20_000;

/** A key as the Keychain holds it, which no output may show. */
const KEY_LIKE = /sk-[\w-]{6,}/;

/** These tests are about the persona's answers, which need no tool. */
const NO_TOOLS: BrainTools = { servers: [], maxRounds: 0 };

let config: Config;
let apiKey: string;

beforeAll(async () => {
  config = await fetchTestConfig();
  const session = new AbortController();
  const secret = await fetchKeychainSecret(LLM_API_KEY_ITEM, session.signal);
  session.abort();
  if (!secret.ok) {
    throw new Error(`these tests need the language model's key in the Keychain: ${secret.error}`);
  }
  apiKey = secret.secret;
});

// The transcription service cannot be told the language, so a question as short as "Qui es-tu ?"
// may be heard as English: the answers are checked on the exact questions, at the brain.
describe("Beni's answers from the real language model", () => {
  it('say who Beni is in French, with "vous"', async () => {
    const answer = await fetchBrainAnswer('fr', 'Qui es-tu ?');

    expect(answer).toContain('Beni');
    expect(answer).toMatch(/(?<!\p{L})(vous|votre|vos)(?!\p{L})/iu);
    expect(answer).not.toMatch(/(?<!\p{L})(tu|toi|ton|ta|tes|te)(?!\p{L})/iu);
    expect(findSpeechProblems(answer)).toEqual([]);
  });

  it('say who Beni is in English', async () => {
    const answer = await fetchBrainAnswer('en', 'Who are you?');

    expect(answer).toContain('Beni');
    expect(findSpeechProblems(answer)).toEqual([]);
  });

  it('write numbers as they are said', async () => {
    const answer = await fetchBrainAnswer('fr', 'Combien font douze fois douze ?');

    expect(answer).not.toMatch(/\d/);
    expect(findSpeechProblems(answer)).toEqual([]);
  });
});

describe('a session through the real transcription service and language model', () => {
  it('answers a follow-up in the light of the turn before, timed, with metadata-only logs', async () => {
    const session = await fetchAnsweredSession('fr', [
      "Je m'appelle Camille.",
      'Comment je m’appelle ?',
    ]);

    expect(session.problems).toEqual([]);
    expect(session.answers).toHaveLength(2);
    expect(session.answers[1]).toContain('Camille');
    for (const answer of session.answers) {
      expect(findSpeechProblems(answer)).toEqual([]);
    }
    expect(session.thinkingMs).toHaveLength(2);
    for (const ms of session.thinkingMs) {
      expect(ms).toBeGreaterThan(0);
    }
    expect(session.logs).toContain('"outcome":"answered"');
    expect(session.logs).not.toContain('Camille');
    expect(KEY_LIKE.test(session.logs)).toBe(false);
  });
});

describe('the beni-voice command', () => {
  it('does not start without the key, and names the Keychain item to create', async () => {
    const tempDir = makeTestTempDir();
    try {
      // A security command that finds no item, as on a Mac where the key was never added.
      const security = join(tempDir, 'security');
      writeFileSync(
        security,
        '#!/bin/sh\n' +
          'echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2\n' +
          'exit 44\n',
      );
      chmodSync(security, 0o755);
      const beniVoice = new BeniVoiceProcess({ PATH: `${tempDir}:${process.env.PATH ?? ''}` });

      expect(await beniVoice.exited).toBe(1);
      expect(beniVoice.stderr).toContain('could not be found in the keychain');
      expect(beniVoice.stderr).toContain(
        'security add-generic-password -U -s beni-voice -a ai.linagora.com -w',
      );
      expect(beniVoice.stdout).not.toContain('Press Enter');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not start when the API does not serve the model, and lists those it serves', async () => {
    const beniVoice = new BeniVoiceProcess({ BENI_LLM_MODEL: 'no-such-model' });

    expect(await beniVoice.exited).toBe(1);
    expect(beniVoice.stderr).toContain(
      `The language model's API at ${config.llm.baseUrl} does not serve no-such-model.`,
    );
    expect(beniVoice.stderr).toContain(config.llm.model);
    expect(beniVoice.stdout).not.toContain('Press Enter');
    expect(KEY_LIKE.test(beniVoice.stdout + beniVoice.stderr)).toBe(false);
  });
});

/** Asks the brain a question as text, at the start of a session. */
async function fetchBrainAnswer(language: SessionLanguage, question: string): Promise<string> {
  const brain = makeChatBrain(makeTestModel(), language, NO_TOOLS, SYSTEM_CLOCK);
  const answer = await brain.answer(question, []);
  if (!answer.ok) {
    throw new Error(`the brain did not answer "${question}": ${answer.error}`);
  }
  return answer.text;
}

function makeTestModel(): OpenAiChatModel {
  return makeOpenAiChatModel({ ...config.llm, apiKey, timeoutMs: ANSWER_TIMEOUT_MS });
}

interface AnsweredSession {
  readonly answers: string[];
  readonly thinkingMs: (number | null)[];
  readonly problems: TurnEvent[];
  readonly logs: string;
}

/** Asks the questions in turn, in one session, as the presenter would say them. */
async function fetchAnsweredSession(
  language: SessionLanguage,
  questions: readonly string[],
): Promise<AnsweredSession> {
  const session = new AbortController();
  const tempDir = makeTestTempDir();
  try {
    const voice = makeSayVoice({ voices: config.voices.say, tempDir, signal: session.signal });
    const said: Uint8Array[] = [];
    for (const question of questions) {
      said.push(await fetchSaidQuestion(voice, question, language));
    }
    const shown: TurnEvent[] = [];
    const logs = makeCapturedLogs();
    const conversation = new Conversation(
      {
        clock: SYSTEM_CLOCK,
        recorder: makeReplayRecorder(said),
        transcriber: makeTranscriptionClient({
          url: config.transcriptionUrl,
          signal: session.signal,
        }),
        brain: makeChatBrain(makeTestModel(), language, NO_TOOLS, SYSTEM_CLOCK),
        voices: [voice],
        output: { kind: 'mac', speaker: { play: () => Promise.resolve({ ok: true }) } },
        display: {
          show: (event) => {
            shown.push(event);
          },
        },
        logger: logs.logger,
      },
      { language },
    );
    let unasked = questions.length;
    while (unasked > 0) {
      await conversation.pushToTalk();
      await conversation.pushToTalk();
      unasked -= 1;
    }
    return {
      answers: textsOf(shown, 'answer'),
      thinkingMs: shown.flatMap((event) =>
        event.type === 'timings' ? [event.timings.thinkingMs] : [],
      ),
      problems: shown.filter((event) => event.type === 'problem'),
      logs: logs.text,
    };
  } finally {
    session.abort();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** What keeps an answer from reading as speech: more than three sentences, markdown or links. */
function findSpeechProblems(answer: string): string[] {
  const sentences = answer.split(/(?<=[.!?…])\s+/).filter((sentence) => sentence.trim() !== '');
  return [
    ...(sentences.length > 3 ? [`${String(sentences.length)} sentences`] : []),
    ...(/[*#_`[\]|]|^\s*[-•]\s/m.test(answer) ? ['markdown'] : []),
    ...(/https?:|www\./i.test(answer) ? ['a link'] : []),
    ...(answer.includes('\n') ? ['more than one line'] : []),
  ];
}
