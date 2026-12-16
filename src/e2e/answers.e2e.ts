import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import { makeSayVoice } from '../adapters/say-voice.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import { type Config, makeBrainSettings, makeConversationSettings } from '../config.ts';
import { type BrainTools, makeChatBrain } from '../conversation/chat-brain.ts';
import { Conversation } from '../conversation/conversation.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type { ToolServer, TurnEvent } from '../conversation/ports.ts';
import { type Source, selectSources } from '../conversation/sources.ts';
import {
  ALWAYS_SPEAKING,
  BeniVoiceProcess,
  fetchLlmKey,
  fetchSaidQuestion,
  fetchTestConfig,
  findSpeechProblems,
  makeCapturedLogs,
  makeReplayRecorder,
  makeTestChatModel,
  makeTestTempDir,
  SILENT_SPEAKER,
  textsOf,
} from './support.ts';

// End-to-end tests of Beni's answers, against the real language model's API with the key in the
// Keychain, the real transcription service and say. Nothing is played.

/** A key as the Keychain holds it, which no output may show. */
const KEY_LIKE = /sk-[\w-]{6,}/;

/** These tests are about the persona's answers, which need no tool. */
const NO_TOOLS: BrainTools = { servers: [], maxRounds: 0, inboxId: null };

/** What Beni says of what it cannot consult. */
const CANNOT_CONSULT = /ne (peux|pouvez) pas|pas accès|impossible/i;

/**
 * The name of each weekday in each session language, from Sunday as Date#getDay counts. They are
 * written out here, not read from Intl, which makes the line of the date that Beni tells the model.
 */
const WEEKDAYS: Readonly<Record<SessionLanguage, readonly string[]>> = {
  fr: ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'],
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
};

/** How many days from today each of the days that the questions ask about is. */
const DAYS_AHEAD = { today: 0, tomorrow: 1 } as const;

let config: Config;
let apiKey: string;

beforeAll(async () => {
  config = await fetchTestConfig();
  apiKey = await fetchLlmKey();
});

// The answers are checked on the exact questions, at the brain, so that they test the model and
// what Beni says of its answers, without the transcription.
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

  // The model has no clock: it reads the day in the first line of its system message, and takes
  // "demain" for the day after it.
  it.each([
    { language: 'fr', question: 'Quel jour sommes-nous ?', day: 'today' },
    { language: 'en', question: 'What day is it?', day: 'today' },
    { language: 'fr', question: 'Quel jour serons-nous demain ?', day: 'tomorrow' },
  ] as const)(
    'name the weekday of $day, asked "$question" in a session in $language',
    async ({ language, question, day }) => {
      const answer = await fetchBrainAnswer(language, question);

      expect(answer).toMatch(
        new RegExp(`(?<!\\p{L})${computeWeekdayName(language, day)}(?!\\p{L})`, 'iu'),
      );
      expect(findSpeechProblems(answer)).toEqual([]);
    },
  );
});

// With the mail turned off, the model hears of the calendar and the chat only, and is offered
// their tools, which read nothing here.
describe("Beni's answers with the mail turned off", () => {
  it('say that Beni cannot consult the mail, and call no tool', async () => {
    const tools: BrainTools = {
      servers: selectSources(['calendar', 'chat']).map(makeIdleServer),
      maxRounds: config.tools.maxRounds,
      inboxId: null,
    };
    const brain = makeChatBrain(
      makeTestChatModel(config, apiKey),
      makeBrainSettings(config, 'fr'),
      tools,
      SYSTEM_CLOCK,
    );

    const answer = await brain.answer("Est-ce que j'ai des mails importants non lus ?", []);

    expect(answer.ok, answer.ok ? 'answered' : answer.error).toBe(true);
    expect(answer.toolUses).toEqual([]);
    expect(answer.ok && CANNOT_CONSULT.test(answer.text)).toBe(true);
    expect(findSpeechProblems(answer.ok ? answer.text : '')).toEqual([]);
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

/** A server that lists the source's allowed tools as only reading, and reads nothing. */
function makeIdleServer(source: Source): ToolServer {
  return {
    name: source.serverName,
    tools: source.tools.map((name) => ({
      name,
      description: `The ${name} tool of ${source.displayName}.`,
      inputSchema: { type: 'object', properties: {} },
      readOnly: true,
    })),
    callTool: () => Promise.resolve({ ok: true, content: 'Nothing.' }),
  };
}

/** The weekday of today or of tomorrow in the session language, by the Mac's own calendar. */
function computeWeekdayName(language: SessionLanguage, day: keyof typeof DAYS_AHEAD): string {
  const name =
    WEEKDAYS[language][(new Date().getDay() + DAYS_AHEAD[day]) % WEEKDAYS[language].length];
  if (name === undefined) {
    throw new Error('Date#getDay gave no weekday');
  }
  return name;
}

/** Asks the brain a question as text, at the start of a session. */
async function fetchBrainAnswer(language: SessionLanguage, question: string): Promise<string> {
  const brain = makeChatBrain(
    makeTestChatModel(config, apiKey),
    makeBrainSettings(config, language),
    NO_TOOLS,
    SYSTEM_CLOCK,
  );
  const answer = await brain.answer(question, []);
  if (!answer.ok) {
    throw new Error(`the brain did not answer "${question}": ${answer.error}`);
  }
  return answer.text;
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
        voiceDetector: ALWAYS_SPEAKING,
        transcriber: makeTranscriptionClient({
          url: config.transcriptionUrl,
          signal: session.signal,
        }),
        brain: makeChatBrain(
          makeTestChatModel(config, apiKey),
          makeBrainSettings(config, language),
          NO_TOOLS,
          SYSTEM_CLOCK,
        ),
        voices: [voice],
        output: { kind: 'mac', speaker: SILENT_SPEAKER },
        display: {
          show: (event) => {
            shown.push(event);
          },
        },
        logger: logs.logger,
      },
      makeConversationSettings(config, language),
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
