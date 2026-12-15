import { rmSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';

import { runProcess } from '../adapters/processes.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import { makeConversationSettings } from '../config.ts';
import { Conversation } from '../conversation/conversation.ts';
import type { TurnEvent } from '../conversation/ports.ts';
import {
  ALWAYS_SPEAKING,
  ECHO_BRAIN,
  fetchTestConfig,
  makeReplayRecorder,
  makeTestTempDir,
  SILENT_SPEAKER,
} from './support.ts';

// The latency of questions asked after a pause, against the real transcription service. The
// transcription time runs from the end of the recording to the transcript.

const IDLE_MS = 15_000;
const TRANSCRIPTION_BUDGET_MS = 300;
/** Questions of 2 to 5 s, one per turn, with how long Thomas takes to say each. */
const QUESTIONS: readonly { text: string; speakingMs: number; keyWords: readonly string[] }[] = [
  {
    text: "Qu'est-ce que j'ai à l'agenda demain matin ?",
    speakingMs: 2_100,
    keyWords: ['agenda', 'demain'],
  },
  {
    text: "Bonjour Beni, qu'est-ce que j'ai à l'agenda aujourd'hui ?",
    speakingMs: 3_300,
    keyWords: ['agenda', 'aujourd'],
  },
  {
    text: "Bonjour Beni, est-ce que j'ai des messages non lus, et qui m'a mentionné dans le chat ?",
    speakingMs: 4_600,
    keyWords: ['messages', 'mentionn'],
  },
];
const SPEAKING_MS = QUESTIONS.reduce((total, question) => total + question.speakingMs, 0);

describe('questions asked after a pause', () => {
  it(
    `are transcribed in under ${String(TRANSCRIPTION_BUDGET_MS)} ms, turn after turn`,
    { timeout: QUESTIONS.length * IDLE_MS + SPEAKING_MS + 30_000 },
    async ({ annotate }) => {
      const config = await fetchTestConfig();
      const session = new AbortController();
      const tempDir = makeTestTempDir();
      try {
        const questions: Uint8Array[] = [];
        for (const question of QUESTIONS) {
          questions.push(
            await fetchSpokenQuestion(question.text, config.voices.say.fr, tempDir, session.signal),
          );
        }
        const transcriber = makeTranscriptionClient({
          url: config.transcriptionUrl,
          signal: session.signal,
        });
        // A transcription ends any warm period an earlier test left open, so the pauses are idle.
        const greeting = await fetchSpokenQuestion(
          'Bonjour Beni.',
          config.voices.say.fr,
          tempDir,
          session.signal,
        );
        await transcriber.transcribe(greeting, 'fr');
        const shown: TurnEvent[] = [];
        const conversation = new Conversation(
          {
            clock: SYSTEM_CLOCK,
            recorder: makeReplayRecorder(questions),
            voiceDetector: ALWAYS_SPEAKING,
            transcriber,
            brain: ECHO_BRAIN,
            voices: [],
            output: { kind: 'mac', speaker: SILENT_SPEAKER },
            display: {
              show: (event) => {
                shown.push(event);
              },
            },
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
          },
          makeConversationSettings(config, 'fr'),
        );

        for (const question of QUESTIONS) {
          await sleep(IDLE_MS);
          await conversation.pushToTalk();
          await sleep(question.speakingMs);
          await conversation.pushToTalk();
        }

        const transcriptionMs = shown.flatMap((event) =>
          event.type === 'timings' ? [event.timings.transcriptionMs] : [],
        );
        // Other work on the Mac slows the GPU down, so the load tells a slow turn apart from a bug.
        await annotate(
          `transcription after each pause: ${transcriptionMs.join(', ')} ms, ` +
            `load average ${loadavg()[0]?.toFixed(1) ?? 'unknown'}`,
        );
        expect(shown.filter((event) => event.type === 'problem')).toEqual([]);
        const heard = shown.flatMap((event) => (event.type === 'heard' ? [event.text] : []));
        expect(heard).toHaveLength(QUESTIONS.length);
        QUESTIONS.forEach((question, turn) => {
          for (const word of question.keyWords) {
            expect(heard[turn]?.toLowerCase()).toContain(word);
          }
        });
        expect(transcriptionMs).toHaveLength(QUESTIONS.length);
        for (const ms of transcriptionMs) {
          expect(ms).toBeLessThan(TRANSCRIPTION_BUDGET_MS);
        }
      } finally {
        session.abort();
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );
});

/** A question as the microphone recorder hands it over: 16 kHz mono 16-bit WAV, said by say. */
async function fetchSpokenQuestion(
  text: string,
  voice: string,
  tempDir: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const path = join(tempDir, 'question.wav');
  const said = await runProcess(
    'say',
    ['-v', voice, '--file-format=WAVE', '--data-format=LEI16@16000', '-o', path, text],
    { signal },
  );
  if (!said.ok) {
    throw new Error(`say could not speak the question: ${said.error}`);
  }
  try {
    return new Uint8Array(await readFile(path));
  } finally {
    await rm(path, { force: true });
  }
}
