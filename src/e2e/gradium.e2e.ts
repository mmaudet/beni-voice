import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { closeFakeHttpServers, startFakeHttpServer } from '../adapters/fake-http-server.ts';
import { makeGradiumVoice } from '../adapters/gradium-voice.ts';
import type { SpeechLimits } from '../adapters/speech-stream.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import type { Config } from '../config.ts';
import { gatherSpeech } from '../conversation/speech.ts';
import {
  BeniVoiceProcess,
  fetchGradiumKey,
  fetchTestConfig,
  findLatePieces,
  makeTestTempDir,
  recordVoiceTurn,
  runCommandTurn,
  THREE_SENTENCES,
} from './support.ts';

// End-to-end tests of Gradium's voice, against its real API with the key in the Keychain, and the
// real transcription service. Nothing is played aloud.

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
    try {
      const voice = makeGradiumVoice({
        url: config.voices.gradiumUrl,
        apiKey: await fetchGradiumKey(),
        voices: config.voices.gradium,
        limits: GRADIUM_LIMITS,
        signal: session.signal,
      });

      const { writes, problems } = await recordVoiceTurn(voice, THREE_SENTENCES);

      expect(problems).toEqual([]);
      expect(writes[0]?.atMs ?? Number.POSITIVE_INFINITY).toBeLessThan(1_000);
      expect(findLatePieces(writes)).toEqual([]);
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
      // At startup, Gradium is asked for the three phrases that Beni says while it reads Twake,
      // which say renders once it refuses, then for the answer.
      expect(gradium.headers.map((headers) => headers['x-api-key'])).toEqual(
        Array(4).fill('fake-gradium-key'),
      );
      expect(beniVoice.stderr).toContain(
        '"event":"acknowledgements_ready","calendar":"say","mail":"say","chat":"say"',
      );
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
