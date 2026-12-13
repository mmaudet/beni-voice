import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { inject } from 'vitest';

import { makeJsonLogger } from '../adapters/json-logger.ts';
import {
  fetchKeychainSecret,
  GRADIUM_API_KEY_ITEM,
  type KeychainItem,
  LLM_API_KEY_ITEM,
} from '../adapters/keychain.ts';
import { makeOpenAiChatModel, type OpenAiChatModel } from '../adapters/openai-chat-model.ts';
import { type Config, fetchConfig } from '../config.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type {
  Brain,
  Logger,
  Recorder,
  Speaker,
  TurnEvent,
  VoiceProvider,
} from '../conversation/ports.ts';
import { gatherSpeech } from '../conversation/speech.ts';

// What the end-to-end tests share.

/** The repository root, where beni-voice runs and finds its config file. */
export const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** The name of every temporary folder a test makes, unlike those of beni-voice itself. */
export const TEST_TEMP_DIR_PREFIX = 'beni-voice-e2e-';

/** Well above beni-voice's own: the tests check what the model answers, not how fast. */
const ANSWER_TIMEOUT_MS = 20_000;

/** ffplay plays to SDL's dummy driver, so nothing is heard. */
export const SILENT_PLAYBACK: { readonly SDL_AUDIODRIVER: string } = { SDL_AUDIODRIVER: 'dummy' };

/**
 * The config beni-voice would run with: its config file, with the environment's overrides and
 * the tests' transcription service.
 */
export async function fetchTestConfig(): Promise<Config> {
  const loaded = await fetchConfig(join(ROOT, 'beni-voice.config.json'), {
    ...process.env,
    BENI_TRANSCRIPTION_URL: inject('transcriptionUrl'),
  });
  if (!loaded.ok) {
    throw new Error(loaded.errors.join('\n'));
  }
  return loaded.config;
}

/** Gradium's key from the Keychain, for the tests that pay for its voice. */
export function fetchGradiumKey(): Promise<string> {
  return fetchTestKey(GRADIUM_API_KEY_ITEM, "Gradium's key");
}

/** The language model's key from the Keychain, for the tests that ask the real model. */
export function fetchLlmKey(): Promise<string> {
  return fetchTestKey(LLM_API_KEY_ITEM, "the language model's key");
}

async function fetchTestKey(item: KeychainItem, what: string): Promise<string> {
  const session = new AbortController();
  const secret = await fetchKeychainSecret(item, session.signal);
  session.abort();
  if (!secret.ok) {
    throw new Error(`this test needs ${what} in the Keychain: ${secret.error}`);
  }
  return secret.secret;
}

/** The real language model, which the tests wait for longer than beni-voice does. */
export function makeTestChatModel(config: Config, apiKey: string): OpenAiChatModel {
  return makeOpenAiChatModel({ ...config.llm, apiKey, timeoutMs: ANSWER_TIMEOUT_MS });
}

/**
 * What keeps an answer from reading as speech: more than three sentences, markdown or links. The
 * problems are named, never quoted, as the answer may tell what the presenter's calendar holds.
 */
export function findSpeechProblems(answer: string): string[] {
  const sentences = answer.split(/(?<=[.!?…])\s+/).filter((sentence) => sentence.trim() !== '');
  return [
    ...(sentences.length > 3 ? [`${String(sentences.length)} sentences`] : []),
    ...(/[*#_`[\]|]|^\s*[-•]\s/m.test(answer) ? ['markdown'] : []),
    ...(/https?:|www\./i.test(answer) ? ['a link'] : []),
    ...(answer.includes('\n') ? ['more than one line'] : []),
  ];
}

/** A brain that says the question back, for the tests of the voice chain around the brain. */
export const ECHO_BRAIN: Brain = {
  answer: (question) => Promise.resolve({ ok: true, text: question, toolUses: [] }),
};

/** A private temporary folder for one test, which the test removes. */
export function makeTestTempDir(): string {
  return mkdtempSync(join(tmpdir(), TEST_TEMP_DIR_PREFIX));
}

/** A recorder that hands over the given questions in turn, in place of the microphone. */
export function makeReplayRecorder(questions: readonly Uint8Array[]): Recorder {
  const pending = [...questions];
  return {
    start: () => {
      const wav = pending.shift();
      if (wav === undefined) {
        return Promise.resolve({ ok: false, error: 'the test has no question left to replay' });
      }
      return Promise.resolve({
        ok: true,
        recording: {
          stop: () => Promise.resolve({ ok: true, wav }),
          discard: () => Promise.resolve(),
        },
      });
    },
  };
}

/** A speaker that plays nothing, for the tests that do not listen to Beni. */
export const SILENT_SPEAKER: Speaker = {
  start: () => ({
    write: () => undefined,
    finish: () => Promise.resolve({ ok: true }),
    stop: () => Promise.resolve(),
  }),
};

/** The presenter's question as the voice says it, to replay in place of the microphone. */
export async function fetchSaidQuestion(
  voice: VoiceProvider,
  question: string,
  language: SessionLanguage,
): Promise<Uint8Array> {
  const said = await gatherSpeech(voice.synthesize(question, language));
  if (!said.ok) {
    throw new Error(`say could not speak the question: ${said.error}`);
  }
  return said.wav;
}

/** A JSON logger whose lines a test reads back. */
export interface CapturedLogs {
  readonly logger: Logger;
  /** The lines logged so far. */
  readonly text: string;
}

export function makeCapturedLogs(): CapturedLogs {
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk: Buffer) => {
    text += chunk.toString();
  });
  return {
    logger: makeJsonLogger({ level: 'info', output }),
    get text() {
      return text;
    },
  };
}

/** The texts of the turn events of one type, in order. */
export function textsOf(shown: readonly TurnEvent[], type: 'heard' | 'answer'): string[] {
  return shown.flatMap((event) => (event.type === type ? [event.text] : []));
}

/**
 * The beni-voice command, run as the presenter runs it, with Enter and Ctrl-C at hand. It speaks
 * on the Mac with say only, and uses the tests' transcription service, unless env says
 * otherwise, whatever the config file says. Only the tests of Gradium pay for its voice.
 */
export class BeniVoiceProcess {
  readonly exited: Promise<number | null>;
  readonly #cli: ChildProcessWithoutNullStreams;
  #stdout = '';
  #stderr = '';
  #hasExited = false;

  constructor(env: Readonly<Record<string, string>> = {}) {
    this.#cli = spawn(process.execPath, ['src/main.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        ...SILENT_PLAYBACK,
        BENI_LOG_LEVEL: 'info',
        BENI_OUTPUT: 'mac',
        BENI_VOICES: 'say',
        BENI_TRANSCRIPTION_URL: inject('transcriptionUrl'),
        ...env,
      },
      stdio: 'pipe',
    });
    this.#cli.stdout.on('data', (chunk: Buffer) => {
      this.#stdout += chunk.toString();
    });
    this.#cli.stderr.on('data', (chunk: Buffer) => {
      this.#stderr += chunk.toString();
    });
    this.exited = new Promise((resolve) => {
      this.#cli.on('close', (code) => {
        this.#hasExited = true;
        resolve(code);
      });
    });
  }

  get stdout(): string {
    return this.#stdout;
  }

  get stderr(): string {
    return this.#stderr;
  }

  /** Writing to its stdin cannot fail while it runs, so there is nothing to return. */
  pressEnter(): void {
    this.#cli.stdin.write('\n');
  }

  /** Sends Ctrl-C; its exit code tells how it went. */
  interrupt(): void {
    this.#cli.kill('SIGINT');
  }

  /** Waits until isDone holds, and fails at once if beni-voice stops first. */
  async until(isDone: () => boolean): Promise<void> {
    const deadline = Date.now() + 20_000;
    while (!isDone()) {
      if (this.#hasExited) {
        throw new Error(`beni-voice stopped early; its output:\n${this.#stdout}${this.#stderr}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out; output so far:\n${this.#stdout}${this.#stderr}`);
      }
      await sleep(50);
    }
  }

  /** The ffmpeg processes beni-voice runs, such as its microphone capture. */
  findFfmpegPids(): number[] {
    return findChildPids(this.#cli.pid ?? -1, 'ffmpeg');
  }

  /** The ffplay processes beni-voice runs to speak on the Mac. */
  findFfplayPids(): number[] {
    return findChildPids(this.#cli.pid ?? -1, 'ffplay');
  }
}

/** The processes of that name that the parent runs. */
export function findChildPids(parentPid: number, name: string): number[] {
  const found = spawnSync('pgrep', ['-P', String(parentPid), name], { encoding: 'utf8' });
  return found.stdout
    .split('\n')
    .filter((line) => line !== '')
    .map(Number);
}

export function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** A letter or a digit, in any script: what words are made of. */
const WORD_CHARACTER = String.raw`[\p{L}\p{N}]`;

/**
 * Whether the text holds the phrase as whole words, as it is or escaped as in a JSON string, the
 * punctuation around the phrase aside: "se" is not found inside "phase", nor "Turn" in "turn".
 */
export function hasWholePhrase(text: string, phrase: string): boolean {
  const words = new RegExp(`${WORD_CHARACTER}(?:.*${WORD_CHARACTER})?`, 'su').exec(phrase)?.[0];
  if (words === undefined) {
    return false;
  }
  return [words, JSON.stringify(words).slice(1, -1)].some((form) => {
    const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<!${WORD_CHARACTER})${escaped}(?!${WORD_CHARACTER})`, 'u').test(text);
  });
}

export async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  if (address === null || typeof address === 'string') {
    throw new Error('the system gave no free port');
  }
  return address.port;
}
