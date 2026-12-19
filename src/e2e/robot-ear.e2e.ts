import { setTimeout as sleep } from 'node:timers/promises';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { findWakeWordSkipReason } from '../adapters/test-speech.ts';
import { makeSayVoice } from '../adapters/say-voice.ts';
import { waitUntil } from '../adapters/wait-until.ts';
import { encodeIntercomFrames, INTERCOM_FRAME_MS } from '../audio/intercom-frames.ts';
import type { Config } from '../config.ts';
import { isRecord } from '../json.ts';
import { type Cockpit, startCockpit } from './cockpit.ts';
import {
  BeniVoiceProcess,
  fetchSaidQuestion,
  fetchTestConfig,
  joinWavs,
  makeSilentWav,
  makeTestTempDir,
  PAUSE_AFTER_PHRASE_MS,
} from './support.ts';

// End-to-end tests of the robot's microphone as Beni's ear, against nebi-cockpit's simulator: a
// second client of the cockpit's intercom, as a person who talks on it, says "Hé Beni" and a
// question, which the simulator plays on its speaker and hears back on its microphone, about 360 ms
// later and softer, as the robot's echo would be. Nothing is written but the voices' WAVs of say.

const WAKE_PHRASE = 'Hé Beni';
const QUESTION = 'Quelle heure est-il ?';
const KEY_WORDS = ['heure'];

/** How long the command may take to start, its checks and the robot's intercom included. */
const STARTUP_LIMIT_MS = 60_000;

/** How long the robot's microphone is left to open once Beni waits for its phrase. */
const MICROPHONE_OPENS_MS = 2_000;

/** How long Beni may take to wake on the phrase that the simulator hears, and to transcribe. */
const HEARD_LIMIT_MS = 30_000;

/** How far ahead of its time a frame goes to the cockpit, as Beni's own voice does. */
const LEAD_MS = 80;

/** How long say may take to render the phrase and the question. */
const RENDER_LIMIT_MS = 20_000;

/**
 * How long the phrase and the question may take to be said on the intercom: their audio lasts about
 * 5 s, and the cockpit may take 5 s to start the intercom and 5 s to give the speaker.
 */
const TALK_LIMIT_MS = 20_000;

/** How long beni-voice may take to quit once interrupted. */
const EXIT_LIMIT_MS = 10_000;

/** What the test may take, which is the sum of its waits: none outlasts the test. */
const TEST_LIMIT_MS =
  RENDER_LIMIT_MS +
  STARTUP_LIMIT_MS +
  MICROPHONE_OPENS_MS +
  TALK_LIMIT_MS +
  HEARD_LIMIT_MS +
  EXIT_LIMIT_MS;

/**
 * How long a silence ends the question. The simulator's microphone adds a loud chirp of 200 ms
 * every 3 s to what it echoes, which keeps the 5 s that the end-to-end tests give a question by
 * default from ever passing in silence.
 */
const QUESTION_SILENCE_MS = '800';

let config: Config;
let cockpit: Cockpit;
/** Why the test cannot run on this machine, or null when it can. */
let skipReason: string | null = null;

describe("Beni's ear, the robot's microphone, through nebi-cockpit's simulator", () => {
  beforeAll(async () => {
    config = await fetchTestConfig();
    skipReason = await findWakeWordSkipReason(Object.values(config.voices.say));
    if (skipReason !== null) {
      process.stderr.write(`The end-to-end tests of the robot's ear are skipped. ${skipReason}\n`);
      return;
    }
    cockpit = await startCockpit();
  }, STARTUP_LIMIT_MS);

  afterAll(() => {
    if (skipReason === null) {
      cockpit.stop();
    }
  });

  it(
    'wakes on "Hé Beni" that the simulated robot hears, and transcribes the question after it',
    { timeout: TEST_LIMIT_MS },
    async ({ skip }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      const say = makeSayVoice({
        voices: config.voices.say,
        tempDir: makeTestTempDir(),
        signal: AbortSignal.timeout(RENDER_LIMIT_MS),
      });
      const speech = encodeIntercomFrames(
        joinWavs([
          await fetchSaidQuestion(say, WAKE_PHRASE, 'fr'),
          makeSilentWav(PAUSE_AFTER_PHRASE_MS),
          await fetchSaidQuestion(say, QUESTION, 'fr'),
          makeSilentWav(1_500),
        ]),
      );
      if (!speech.ok) {
        throw new Error(speech.error);
      }
      const beniVoice = new BeniVoiceProcess({
        BENI_OUTPUT: 'robot',
        BENI_COCKPIT_URL: cockpit.url,
        BENI_INPUT: 'robot',
        BENI_HANDS_FREE: 'on',
        BENI_QUESTION_SILENCE_MS: QUESTION_SILENCE_MS,
      });

      await beniVoice.until(
        () => beniVoice.stdout.includes('Waiting for "Hé Beni"'),
        STARTUP_LIMIT_MS,
      );
      await sleep(MICROPHONE_OPENS_MS);
      await talkOnTheIntercom(cockpit.url, speech.frames);
      await beniVoice.until(() => /You: .+/.test(beniVoice.stdout), HEARD_LIMIT_MS);
      beniVoice.interrupt();

      expect(await beniVoice.exited, `its output:\n${beniVoice.output}`).toBe(0);
      const heard = /You: +(.+)/.exec(beniVoice.stdout)?.[1] ?? '';
      for (const word of KEY_WORDS) {
        expect(heard.toLowerCase()).toContain(word);
        // Nothing of the question goes into the logs, which carry metadata only.
        expect(beniVoice.stderr.toLowerCase()).not.toContain(word);
      }
    },
  );
});

/**
 * Says the frames on nebi-cockpit's intercom as a second client does, such as the cockpit's own
 * page: it starts the intercom, takes the speaker, sends each frame shortly before its time, and
 * lets the speaker go once the last one has played.
 */
async function talkOnTheIntercom(cockpitUrl: string, frames: readonly Uint8Array[]): Promise<void> {
  const socket = new WebSocket(`${cockpitUrl.replace('http:', 'ws:')}/ws/intercom`);
  socket.binaryType = 'arraybuffer';
  const states: Readonly<Record<string, unknown>>[] = [];
  socket.addEventListener('message', (event) => {
    const data: unknown = event.data;
    if (typeof data === 'string') {
      const message: unknown = JSON.parse(data);
      if (isRecord(message) && message.type === 'state') {
        states.push(message);
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => {
      resolve();
    });
    socket.addEventListener('error', () => {
      reject(new Error("the test could not reach nebi-cockpit's intercom"));
    });
  });
  try {
    socket.send(JSON.stringify({ type: 'start' }));
    if (!(await waitUntil(() => states.some((state) => state.joined === true), 5_000))) {
      throw new Error("nebi-cockpit's intercom did not start for the test's client");
    }
    socket.send(JSON.stringify({ type: 'talk', on: true }));
    if (!(await waitUntil(() => states.some((state) => state.talking === true), 5_000))) {
      throw new Error("nebi-cockpit did not give the test's client the speaker");
    }
    const startedAt = Date.now();
    for (const [index, frame] of frames.entries()) {
      await sleep(Math.max(0, startedAt + index * INTERCOM_FRAME_MS - LEAD_MS - Date.now()));
      socket.send(frame);
    }
    await sleep(Math.max(0, startedAt + frames.length * INTERCOM_FRAME_MS - Date.now()));
    socket.send(JSON.stringify({ type: 'talk', on: false }));
    socket.send(JSON.stringify({ type: 'stop' }));
  } finally {
    socket.close();
  }
}
