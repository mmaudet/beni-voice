import { readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { beforeAll, describe, expect, it } from 'vitest';

import { makeFfplaySpeaker } from '../adapters/ffplay-speaker.ts';
import { makeSayVoice } from '../adapters/say-voice.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import { encodeWav } from '../audio/wav.ts';
import { type Config, makeConversationSettings } from '../config.ts';
import { Conversation } from '../conversation/conversation.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import { SPOKEN_MESSAGES } from '../conversation/messages.ts';
import type { TurnEvent } from '../conversation/ports.ts';
import {
  ALWAYS_SPEAKING,
  BeniVoiceProcess,
  ECHO_BRAIN,
  fetchSaidQuestion,
  fetchTestConfig,
  findFreePort,
  hasWholePhrase,
  makeCapturedLogs,
  makeReplayRecorder,
  makeTestTempDir,
  occurrences,
  parseLogRecords,
  PRIMER_WORD,
  SILENT_PLAYBACK,
  TEST_TEMP_DIR_PREFIX,
  textsOf,
} from './support.ts';

// End-to-end tests against the real transcription service, say, ffplay and microphone.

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
  { language: 'fr', question: 'Qui es-tu ?', keyWords: ['qui es-tu'] },
  { language: 'en', question: 'What is on my calendar today?', keyWords: ['calendar', 'today'] },
];

/** A second of silence, as the microphone records it: 16-bit mono samples at 16 kHz. */
const SECOND_OF_SILENCE = encodeWav(new Uint8Array(2 * 16_000), 16_000);

/**
 * Beni thinks, and calls the language model, only when it understood the question, which it may
 * not with the room's sound: the time of each call then follows the thinking.
 */
const TIMINGS_LINE =
  /recording \d+\.\d\d s · transcription \d+\.\d\d s · thinking (\d+\.\d\d s · model \d+\.\d\d s(, \d+\.\d\d s)*|n\/a) · synthesis say \d+\.\d\d s · first audio \d+\.\d\d s/;

let config: Config;

beforeAll(async () => {
  config = await fetchTestConfig();
});

describe.each(QUESTIONS)(
  'an echo turn of "$question" in a $language session, through every real adapter but the microphone',
  ({ language, question, keyWords }) => {
    it('transcribes the question, says it back and plays it, with metadata-only logs', async () => {
      const session = new AbortController();
      const tempDir = makeTestTempDir();
      try {
        const voice = makeSayVoice({
          voices: config.voices.say,
          tempDir,
          signal: session.signal,
        });
        const said = await fetchSaidQuestion(voice, question, language);
        const speaker = makeFfplaySpeaker({ signal: session.signal });
        let playbacks = 0;
        const shown: TurnEvent[] = [];
        const logs = makeCapturedLogs();
        const conversation = new Conversation(
          {
            clock: SYSTEM_CLOCK,
            recorder: makeReplayRecorder([said]),
            voiceDetector: ALWAYS_SPEAKING,
            transcriber: makeTranscriptionClient({
              url: config.transcriptionUrl,
              signal: session.signal,
            }),
            brain: ECHO_BRAIN,
            voices: [voice],
            output: {
              kind: 'mac',
              speaker: {
                start: () => {
                  playbacks += 1;
                  return speaker.start();
                },
              },
            },
            display: {
              show: (event) => {
                shown.push(event);
              },
            },
            logger: logs.logger,
          },
          makeConversationSettings(config, language),
        );

        await conversation.pushToTalk();
        await conversation.pushToTalk();

        const heard = textsOf(shown, 'heard').join(' ');
        for (const word of keyWords) {
          expect(heard.toLowerCase()).toContain(word);
        }
        expect(heard).not.toMatch(PRIMER_WORD);
        expect(textsOf(shown, 'answer')).toEqual([heard]);
        expect(shown.filter((event) => event.type === 'problem')).toEqual([]);
        expect(playbacks).toBe(1);
        const timings = shown.find((event) => event.type === 'timings');
        expect(timings?.type === 'timings' && timings.timings.firstAudioMs).toBeGreaterThan(0);
        expect(logs.text).toContain('"event":"turn"');
        for (const word of keyWords) {
          expect(logs.text.toLowerCase()).not.toContain(word);
        }
        expect(readdirSync(tempDir)).toEqual([]);
      } finally {
        session.abort();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  },
);

describe('a turn of silence in a French session, through the real transcription service', () => {
  it('hears nothing, and says that it did not understand', async () => {
    const session = new AbortController();
    const tempDir = makeTestTempDir();
    try {
      const shown: TurnEvent[] = [];
      const conversation = new Conversation(
        {
          clock: SYSTEM_CLOCK,
          recorder: makeReplayRecorder([SECOND_OF_SILENCE]),
          voiceDetector: ALWAYS_SPEAKING,
          transcriber: makeTranscriptionClient({
            url: config.transcriptionUrl,
            signal: session.signal,
          }),
          brain: ECHO_BRAIN,
          voices: [makeSayVoice({ voices: config.voices.say, tempDir, signal: session.signal })],
          output: { kind: 'mac', speaker: makeFfplaySpeaker({ signal: session.signal }) },
          display: {
            show: (event) => {
              shown.push(event);
            },
          },
          logger: makeCapturedLogs().logger,
        },
        makeConversationSettings(config, 'fr'),
      );

      await conversation.pushToTalk();
      await conversation.pushToTalk();

      expect(shown.filter((event) => event.type === 'problem')).toEqual([]);
      expect(textsOf(shown, 'heard')).toEqual(['']);
      expect(textsOf(shown, 'answer')).toEqual([SPOKEN_MESSAGES.fr.notUnderstood]);
    } finally {
      session.abort();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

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
    // The live servers all start and list every allowed tool as only reading, and Twake Mail lists
    // its inbox, so Beni has no source, tool or inbox to warn of.
    expect(beniVoice.stderr).not.toContain('tool_unavailable');
    expect(beniVoice.stderr).not.toContain('source_unavailable');
    expect(logEventsOf(beniVoice.stderr)).not.toContain('inbox_not_found');
    expect(logEventsOf(beniVoice.stderr)).toContain('turn');
    expect(logEventsOf(beniVoice.stderr)).toContain('question_ended');
    expect(logEventsOf(beniVoice.stderr)).not.toContain('keep_warm_failed');
    expect(logEventsOf(beniVoice.stderr)).not.toContain('keep_warm_unavailable');
    expect(logEventsOf(beniVoice.stderr)).not.toContain('brain_keep_warm_failed');
    // What the microphone heard may be anyone's words: a failure does not print it.
    const logsCarrySpeech = spokenLines(beniVoice.stdout).some((said) =>
      hasWholePhrase(beniVoice.stderr, said),
    );
    expect(logsCarrySpeech).toBe(false);
  });

  it('quits on Ctrl-C during its startup checks, as it does once ready', async () => {
    const beniVoice = new BeniVoiceProcess();

    await beniVoice.until(() => beniVoice.stdout.includes('Checking '));
    beniVoice.interrupt();

    expect(await beniVoice.exited, `its output:\n${beniVoice.output}`).toBe(0);
    expect(beniVoice.stdout).toContain('Bye.');
    expect(beniVoice.stdout).not.toContain('Press Enter to talk');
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
    .filter((name) => name.startsWith('beni-voice-') && !name.startsWith(TEST_TEMP_DIR_PREFIX))
    .sort();
}

function logEventsOf(stderr: string): string[] {
  return parseLogRecords(stderr).flatMap(({ event }) => (typeof event === 'string' ? [event] : []));
}

/** What Beni heard and said, as shown in the terminal. */
function spokenLines(stdout: string): string[] {
  return stdout
    .split('\n')
    .flatMap((line) => /^(?:You|Beni):\s+(.+)$/.exec(line)?.slice(1) ?? [])
    .filter((text) => text !== '(nothing understood)');
}
