import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { closeFakeHttpServers, startFakeHttpServer } from '../adapters/fake-http-server.ts';
import { makeGradiumVoice } from '../adapters/gradium-voice.ts';
import type { SpeechLimits } from '../adapters/speech-stream.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import { computeWavAudioMs, encodeWav } from '../audio/wav.ts';
import type { Config } from '../config.ts';
import { Conversation } from '../conversation/conversation.ts';
import type { Speaker, TurnEvent } from '../conversation/ports.ts';
import { gatherSpeech, joinPieces } from '../conversation/speech.ts';
import {
  BeniVoiceProcess,
  ECHO_BRAIN,
  fetchGradiumKey,
  fetchTestConfig,
  makeCapturedLogs,
  makeReplayRecorder,
  makeTestTempDir,
  occurrences,
} from './support.ts';

// End-to-end tests of Gradium's voice, against its real API with the key in the Keychain, and the
// real transcription service. Nothing is played aloud.

/** Beni's longest answer, three short sentences, about 12 s of audio. */
const THREE_SENTENCES =
  'Bonjour, je suis Beni, votre assistant vocal. Votre prochaine réunion commence à quatorze ' +
  'heures, dans la salle Jupiter. Pensez à relire le compte rendu de la semaine dernière avant ' +
  "d'y aller.";

/** Twice what beni-voice gives Gradium, so that a slow network does not fail the round trip. */
const GRADIUM_LIMITS: SpeechLimits = {
  firstSamplesLimitMs: 4_000,
  pieceGapLimitMs: 4_000,
  wholeLimitMs: null,
};

let config: Config;

beforeAll(async () => {
  config = await fetchTestConfig();
});

afterEach(closeFakeHttpServers);

describe("Gradium's voice", () => {
  it.each([
    {
      language: 'fr',
      text: "Bonjour, il fait beau aujourd'hui à Paris.",
      keyWords: ['bonjour', 'beau', 'paris'],
    },
    {
      language: 'en',
      text: 'Good morning, the weather is lovely in London today.',
      keyWords: ['morning', 'weather', 'london'],
    },
  ] as const)(
    'says $language text that the transcription service hears back',
    async ({ language, text, keyWords }) => {
      const session = new AbortController();
      try {
        const voice = makeGradiumVoice({
          url: config.voices.gradiumUrl,
          apiKey: await fetchGradiumKey(),
          voices: config.voices.gradium,
          limits: GRADIUM_LIMITS,
          signal: session.signal,
        });
        const transcriber = makeTranscriptionClient({
          url: config.transcriptionUrl,
          signal: session.signal,
        });

        const speech = await gatherSpeech(voice.synthesize(text, language));
        if (!speech.ok) {
          throw new Error(`Gradium did not speak: ${speech.error}`);
        }
        const heard = await transcriber.transcribe(speech.wav, language);

        expect(heard.ok ? 'heard' : heard.error).toBe('heard');
        const transcript = heard.ok ? heard.text.toLowerCase() : '';
        for (const word of keyWords) {
          expect(transcript).toContain(word);
        }
      } finally {
        session.abort();
      }
    },
  );

  it('has Beni speak within 1 s of the request, and stays ahead of him to the end', async () => {
    const session = new AbortController();
    const writes: { readonly atMs: number; readonly audioMs: number }[] = [];
    const speaker: Speaker = {
      start: () => {
        const received: Uint8Array[] = [];
        return {
          write: (piece) => {
            received.push(piece);
            const audioMs = computeWavAudioMs(joinPieces(received));
            writes.push({ atMs: performance.now(), audioMs });
          },
          finish: () => Promise.resolve({ ok: true }),
          stop: () => Promise.resolve(),
        };
      },
    };
    const shown: TurnEvent[] = [];
    try {
      const conversation = new Conversation(
        {
          clock: SYSTEM_CLOCK,
          recorder: makeReplayRecorder([encodeWav(new Uint8Array(3_200), 16_000)]),
          transcriber: {
            keepWarm: () => Promise.resolve({ ok: true, opened: false }),
            transcribe: () => Promise.resolve({ ok: true, text: THREE_SENTENCES }),
          },
          brain: ECHO_BRAIN,
          voices: [
            makeGradiumVoice({
              url: config.voices.gradiumUrl,
              apiKey: await fetchGradiumKey(),
              voices: config.voices.gradium,
              limits: GRADIUM_LIMITS,
              signal: session.signal,
            }),
          ],
          output: { kind: 'mac', speaker },
          display: {
            show: (event) => {
              shown.push(event);
            },
          },
          logger: makeCapturedLogs().logger,
        },
        { language: 'fr' },
      );

      await conversation.pushToTalk();
      const askedAt = performance.now();
      await conversation.pushToTalk();

      expect(shown.filter((event) => event.type === 'problem')).toEqual([]);
      const startedAt = writes[0]?.atMs ?? Number.POSITIVE_INFINITY;
      expect(startedAt - askedAt).toBeLessThan(1_000);
      // Each piece must come before Beni, who started at the first, has played all those before.
      const late = writes
        .slice(1)
        .filter((write, index) => (writes[index]?.audioMs ?? 0) < write.atMs - startedAt);
      expect(late).toEqual([]);
      expect(writes.at(-1)?.audioMs).toBeGreaterThan(5_000);
    } finally {
      session.abort();
    }
  });
});

describe('the beni-voice command with Gradium', () => {
  it('speaks with Gradium first, with its key from the Keychain', async () => {
    const gradiumKey = await fetchGradiumKey();

    const beniVoice = await runCommandTurn({ BENI_VOICES: 'gradium,say' });

    expect(beniVoice.stdout).toContain('Voices: gradium, then say.');
    expect(beniVoice.stdout).toMatch(/· synthesis gradium \d+\.\d\d s ·/);
    expect(beniVoice.stdout).not.toContain('Problem with');
    expect(beniVoice.stdout.includes(gradiumKey) || beniVoice.stderr.includes(gradiumKey)).toBe(
      false,
    );
  });

  it('warns that Gradium is off without its key, and speaks with say', async () => {
    const tempDir = makeTestTempDir();
    try {
      writeFakeSecurity(tempDir, null);

      const beniVoice = await runCommandTurn({
        BENI_VOICES: 'gradium,say',
        PATH: `${tempDir}:${process.env.PATH ?? ''}`,
      });

      expect(beniVoice.stderr).toContain(
        'Gradium is off, as its key could not be read from the Keychain',
      );
      expect(beniVoice.stderr).toContain(
        'security add-generic-password -U -s beni-voice -a gradium.ai -w',
      );
      expect(beniVoice.stdout).toContain('Voices: say.');
      expect(beniVoice.stdout).toMatch(/· synthesis say \d+\.\d\d s ·/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('has say speak the answer when Gradium refuses, and shows why', async () => {
    const tempDir = makeTestTempDir();
    const gradium = await startFakeHttpServer({
      status: 401,
      body: { detail: 'Invalid or expired API key' },
    });
    try {
      writeFakeSecurity(tempDir, 'fake-gradium-key');

      const beniVoice = await runCommandTurn({
        BENI_VOICES: 'gradium,say',
        BENI_GRADIUM_URL: `${gradium.url}/api`,
        PATH: `${tempDir}:${process.env.PATH ?? ''}`,
      });

      expect(beniVoice.stdout).toContain(
        'Problem with synthesis: gradium: Gradium refused the request: ' +
          'Invalid or expired API key (HTTP 401)',
      );
      expect(beniVoice.stdout).toMatch(/· synthesis gradium failed \d+\.\d\d s, say \d+\.\d\d s ·/);
      expect(beniVoice.stdout).not.toContain('Problem with playback');
      expect(gradium.headers.map((headers) => headers['x-api-key'])).toEqual(['fake-gradium-key']);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not start with Gradium as its only voice and no key for it', async () => {
    const tempDir = makeTestTempDir();
    try {
      writeFakeSecurity(tempDir, null);

      const beniVoice = new BeniVoiceProcess({
        BENI_VOICES: 'gradium',
        PATH: `${tempDir}:${process.env.PATH ?? ''}`,
      });

      expect(await beniVoice.exited).toBe(1);
      expect(beniVoice.stderr).toContain('beni-voice has no voice left to speak with.');
      expect(beniVoice.stdout).not.toContain('Beni is ready');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

/**
 * Runs the command through one turn from the microphone, then quits it with Ctrl-C. No ffplay
 * outlives the turn, not even one started for a voice that failed.
 */
async function runCommandTurn(env: Readonly<Record<string, string>>): Promise<BeniVoiceProcess> {
  const beniVoice = new BeniVoiceProcess(env);
  await beniVoice.until(() => beniVoice.stdout.includes('Press Enter to talk'));
  beniVoice.pressEnter();
  await beniVoice.until(() => beniVoice.stdout.includes('Listening'));
  await sleep(1_500);
  beniVoice.pressEnter();
  await beniVoice.until(() => occurrences(beniVoice.stdout, 'Press Enter to talk') === 2);
  expect(beniVoice.findFfplayPids()).toEqual([]);
  beniVoice.interrupt();
  expect(await beniVoice.exited).toBe(0);
  return beniVoice;
}

/**
 * Puts a security command in a PATH folder that answers for Gradium's item with the given secret,
 * or as if it were missing for null, and leaves every other item to the real command, which holds
 * the language model's key.
 */
function writeFakeSecurity(dir: string, gradiumSecret: string | null): void {
  const gradiumAnswer =
    gradiumSecret === null
      ? 'echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2; exit 44'
      : `echo "${gradiumSecret}"; exit 0`;
  const security = join(dir, 'security');
  writeFileSync(
    security,
    '#!/bin/sh\n' +
      `case " $* " in *" gradium.ai "*) ${gradiumAnswer} ;; esac\n` +
      'exec /usr/bin/security "$@"\n',
  );
  chmodSync(security, 0o755);
}
