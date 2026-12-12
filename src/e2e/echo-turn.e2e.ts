import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

import { makeFfplaySpeaker } from '../adapters/ffplay-speaker.ts';
import { makeJsonLogger } from '../adapters/json-logger.ts';
import { makeSayVoice } from '../adapters/say-voice.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import { type Config, fetchConfig } from '../config.ts';
import { Conversation } from '../conversation/conversation.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type { TurnEvent } from '../conversation/ports.ts';

// End-to-end tests against the real transcription service, say, ffplay and microphone.
// ffplay plays to SDL's dummy driver, so nothing is heard.

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SILENT_PLAYBACK = { SDL_AUDIODRIVER: 'dummy' };
process.env.SDL_AUDIODRIVER = SILENT_PLAYBACK.SDL_AUDIODRIVER;

const QUESTIONS: readonly {
  language: SessionLanguage;
  question: string;
  keyWords: readonly string[];
}[] = [
  {
    language: 'fr',
    question: "Qu'est-ce que j'ai à l'agenda aujourd'hui ?",
    keyWords: ['agenda', 'aujourd'],
  },
  { language: 'en', question: 'What is on my calendar today?', keyWords: ['calendar', 'today'] },
];

const TIMINGS_LINE =
  /recording \d+\.\d\d s · transcription \d+\.\d\d s · synthesis \d+\.\d\d s · first audio \d+\.\d\d s/;

let config: Config;

beforeAll(async () => {
  const loaded = await fetchConfig(join(ROOT, 'beni-voice.config.json'), process.env);
  if (!loaded.ok) {
    throw new Error(loaded.errors.join('\n'));
  }
  config = loaded.config;
});

describe.each(QUESTIONS)(
  'an echo turn in a $language session, through every real adapter but the microphone',
  ({ language, question, keyWords }) => {
    it('transcribes the question, says it back and plays it, with metadata-only logs', async () => {
      const session = new AbortController();
      const tempDir = mkdtempSync(join(tmpdir(), 'beni-voice-e2e-'));
      try {
        const voice = makeSayVoice({ tempDir, signal: session.signal });
        const presenter = await voice.synthesize(question, language);
        if (!presenter.ok) {
          throw new Error(`say could not speak the question: ${presenter.error}`);
        }
        const speaker = makeFfplaySpeaker({ signal: session.signal });
        const played: number[] = [];
        const shown: TurnEvent[] = [];
        const logStream = new PassThrough();
        let logs = '';
        logStream.on('data', (chunk: Buffer) => {
          logs += chunk.toString();
        });
        const conversation = new Conversation(
          {
            clock: SYSTEM_CLOCK,
            recorder: {
              start: () =>
                Promise.resolve({
                  ok: true,
                  recording: {
                    stop: () => Promise.resolve({ ok: true, wav: presenter.wav }),
                    discard: () => Promise.resolve(),
                  },
                }),
            },
            transcriber: makeTranscriptionClient({
              url: config.transcriptionUrl,
              signal: session.signal,
            }),
            voices: [voice],
            speaker: {
              play: (wav) => {
                played.push(wav.length);
                return speaker.play(wav);
              },
            },
            display: {
              show: (event) => {
                shown.push(event);
              },
            },
            logger: makeJsonLogger({ level: 'info', output: logStream }),
          },
          { language },
        );

        await conversation.pushToTalk();
        await conversation.pushToTalk();

        const heard = textsOf(shown, 'heard').join(' ');
        for (const word of keyWords) {
          expect(heard.toLowerCase()).toContain(word);
        }
        expect(textsOf(shown, 'answer')).toEqual([heard]);
        expect(shown.filter((event) => event.type === 'problem')).toEqual([]);
        expect(played).toHaveLength(1);
        const timings = shown.find((event) => event.type === 'timings');
        expect(timings?.type === 'timings' && timings.timings.firstAudioMs).toBeGreaterThan(0);
        expect(logs).toContain('"event":"turn"');
        for (const word of keyWords) {
          expect(logs.toLowerCase()).not.toContain(word);
        }
        expect(readdirSync(tempDir)).toEqual([]);
      } finally {
        session.abort();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  },
);

describe('the beni-voice command', () => {
  it('checks its dependencies, answers a turn from the microphone and quits on Ctrl-C', async () => {
    const tempDirsBefore = listSayTempDirs();
    const beniVoice = new BeniVoiceProcess();

    await beniVoice.until(() => occurrences(beniVoice.stdout, 'Press Enter to talk') === 1);
    beniVoice.pressEnter();
    await beniVoice.until(() => beniVoice.stdout.includes('Listening'));
    await sleep(1_500);
    beniVoice.pressEnter();
    await beniVoice.until(() => occurrences(beniVoice.stdout, 'Press Enter to talk') === 2);
    beniVoice.pressEnter();
    await beniVoice.until(() => occurrences(beniVoice.stdout, 'Listening') === 2);
    const capture = beniVoice.findFfmpegPids();
    beniVoice.interrupt();

    expect(await beniVoice.exited).toBe(0);
    expect(beniVoice.stdout).toMatch(TIMINGS_LINE);
    expect(beniVoice.stdout).not.toContain('Problem with');
    expect(beniVoice.stdout).toContain('Bye.');
    expect(capture).toHaveLength(1);
    expect(capture.filter(isRunning)).toEqual([]);
    expect(listSayTempDirs()).toEqual(tempDirsBefore);
    expect(logEventsOf(beniVoice.stderr)).toContain('turn');
    expect(logEventsOf(beniVoice.stderr)).not.toContain('keep_warm_failed');
    expect(logEventsOf(beniVoice.stderr)).not.toContain('keep_warm_unavailable');
    for (const said of spokenLines(beniVoice.stdout)) {
      expect(beniVoice.stderr).not.toContain(said);
    }
  });

  it('reports a microphone capture that stops during the question', async () => {
    const beniVoice = new BeniVoiceProcess();

    await beniVoice.until(() => beniVoice.stdout.includes('Press Enter to talk'));
    beniVoice.pressEnter();
    await beniVoice.until(() => beniVoice.stdout.includes('Listening'));
    for (const pid of beniVoice.findFfmpegPids()) {
      process.kill(pid, 'SIGKILL');
    }
    await sleep(300);
    beniVoice.pressEnter();
    await beniVoice.until(() => occurrences(beniVoice.stdout, 'Press Enter to talk') === 2);
    beniVoice.interrupt();

    expect(await beniVoice.exited).toBe(0);
    expect(beniVoice.stdout).toContain(
      'Problem with recording: the capture stopped during the question',
    );
    expect(beniVoice.stdout).toContain('You:  (nothing understood)');
  });

  it('refuses to start without ffmpeg, and says how to install it', async () => {
    const beniVoice = new BeniVoiceProcess({ PATH: '/usr/bin:/bin' });

    expect(await beniVoice.exited).toBe(1);
    expect(beniVoice.stderr).toContain('ffmpeg is not installed; ffplay is not installed.');
    expect(beniVoice.stderr).toContain('brew install ffmpeg');
    expect(beniVoice.stdout).not.toContain('Beni is ready');
  });

  it('refuses to start when the transcription service is unreachable, and says how to start it', async () => {
    const url = `http://127.0.0.1:${String(await findFreePort())}`;
    const beniVoice = new BeniVoiceProcess({ BENI_TRANSCRIPTION_URL: url });

    expect(await beniVoice.exited).toBe(1);
    expect(beniVoice.stderr).toContain(`The transcription service is not reachable at ${url}/`);
    expect(beniVoice.stderr).toContain('beni-transcription serve');
    expect(beniVoice.stdout).not.toContain('Beni is ready');
  });
});

/** The beni-voice command, run as the presenter runs it, with Enter and Ctrl-C at hand. */
class BeniVoiceProcess {
  readonly exited: Promise<number | null>;
  readonly #cli: ChildProcessWithoutNullStreams;
  #stdout = '';
  #stderr = '';
  #hasExited = false;

  constructor(env: Readonly<Record<string, string>> = {}) {
    this.#cli = spawn(process.execPath, ['src/main.ts'], {
      cwd: ROOT,
      env: { ...process.env, ...SILENT_PLAYBACK, BENI_LOG_LEVEL: 'info', ...env },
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
    const found = spawnSync('pgrep', ['-P', String(this.#cli.pid ?? -1), 'ffmpeg'], {
      encoding: 'utf8',
    });
    return found.stdout
      .split('\n')
      .filter((line) => line !== '')
      .map(Number);
  }
}

function textsOf(shown: readonly TurnEvent[], type: 'heard' | 'answer'): string[] {
  return shown.flatMap((event) => (event.type === type ? [event.text] : []));
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function listSayTempDirs(): string[] {
  return readdirSync(tmpdir())
    .filter((name) => name.startsWith('beni-voice-') && !name.startsWith('beni-voice-e2e-'))
    .sort();
}

function logEventsOf(stderr: string): string[] {
  return stderr
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const record: unknown = JSON.parse(line);
      return typeof record === 'object' && record !== null && 'event' in record
        ? String(record.event)
        : '';
    });
}

/** What Beni heard and said, as shown in the terminal. */
function spokenLines(stdout: string): string[] {
  return stdout
    .split('\n')
    .flatMap((line) => /^(?:You|Beni):\s+(.+)$/.exec(line)?.slice(1) ?? [])
    .filter((text) => text !== '(nothing understood)');
}

async function findFreePort(): Promise<number> {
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
